use super::{rpc_err, JsonRpcError};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::mem::size_of;
use std::path::Path;
use std::sync::{LazyLock, RwLock};
use walkdir::WalkDir;
use windows::core::{Interface, GUID, HSTRING, PCWSTR, PWSTR};
use windows::Win32::Foundation::SIZE;
use windows::Win32::Graphics::Gdi::*;
use windows::Win32::Storage::EnhancedStorage::{PKEY_AppUserModel_ID, PKEY_Link_TargetParsingPath};
use windows::Win32::System::Com::*;
use windows::Win32::System::WindowsProgramming::GetPrivateProfileStringW;
use windows::Win32::UI::Shell::*;

const LIMIT: usize = 4096;
const EDGE: i32 = 96;

#[derive(Clone)]
enum Target {
    Shortcut(String),
    Package(String),
}

static TARGETS: LazyLock<RwLock<HashMap<String, Target>>> = LazyLock::new(RwLock::default);

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
enum Request {
    Catalog,
    Icon { key: String },
    Activate { key: String },
}

pub(super) async fn handle(params: Value) -> Result<Value, JsonRpcError> {
    let request: Request = serde_json::from_value(params)
        .map_err(|_| rpc_err(1002, "Invalid launcher request", "INVALID_PARAMS"))?;
    tokio::task::spawn_blocking(move || {
        let _apartment = Apartment::new()?;
        match request {
            Request::Catalog => catalog(),
            Request::Icon { key } => Ok(icon(&target(&key)?).unwrap_or(Value::Null)),
            Request::Activate { key } => activate(target(&key)?),
        }
    })
    .await
    .map_err(|_| rpc_err(1000, "Shell worker failed", "INTERNAL"))?
    .map_err(|message| rpc_err(1000, message, "INTERNAL"))
}

struct Apartment;

impl Apartment {
    fn new() -> Result<Self, &'static str> {
        unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }
            .ok()
            .map_err(|_| "Shell initialization failed")?;
        Ok(Self)
    }
}

impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

fn take_string(result: windows::core::Result<PWSTR>) -> Option<String> {
    let ptr = result.ok()?;
    if ptr.is_null() {
        return None;
    }
    let text = unsafe { ptr.to_string() }.ok();
    unsafe { CoTaskMemFree(Some(ptr.0.cast())) };
    text.filter(|name| !name.trim().is_empty())
}

fn item(path: &str) -> Option<IShellItem> {
    unsafe { SHCreateItemFromParsingName(&HSTRING::from(path), None) }.ok()
}

fn display_name(entry: &IShellItem) -> Option<String> {
    take_string(unsafe { entry.GetDisplayName(SIGDN_NORMALDISPLAY) })
        .filter(|name| !name.contains(['\\', '/', '\0']) && name.len() <= 1024)
}

fn key_for(path: &str) -> String {
    hex::encode(Sha256::digest(path.as_bytes()))
}

fn localized_shortcut(path: &Path) -> Option<String> {
    let ini = path.parent()?.join("desktop.ini");
    if !ini.is_file() || ini.is_symlink() {
        return None;
    }
    let mut buffer = [0u16; 1024];
    let length = unsafe {
        GetPrivateProfileStringW(
            windows::core::w!("LocalizedFileNames"),
            &HSTRING::from(path.file_name()?.to_str()?),
            PCWSTR::null(),
            Some(&mut buffer),
            &HSTRING::from(ini.to_str()?),
        )
    } as usize;
    if length == 0 || length >= buffer.len() - 1 {
        return None;
    }
    let value = String::from_utf16(&buffer[..length]).ok()?;
    if !value.starts_with('@') {
        return (!value.contains(['/', '\\', ':'])).then_some(value);
    }
    let (module, number) = value[1..].rsplit_once(',')?;
    let number = number.trim().parse::<i32>().ok()?;
    let module = Path::new(module);
    let filename = module.file_name()?.to_str()?;
    let system = Path::new(&std::env::var_os("SystemRoot")?).join("System32");
    let parent = module.parent()?.to_str()?;
    if !(parent.eq_ignore_ascii_case(r"%SystemRoot%\System32")
        || parent.eq_ignore_ascii_case(r"%windir%\System32")
        || parent.eq_ignore_ascii_case(system.to_str()?))
        || !filename
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || "._-".contains(ch))
    {
        return None;
    }
    let resource = format!("@{},{number}", system.join(filename).display());
    unsafe { SHLoadIndirectString(&HSTRING::from(resource), &mut buffer, None) }.ok()?;
    let end = buffer.iter().position(|unit| *unit == 0)?;
    let name = String::from_utf16(&buffer[..end]).ok()?;
    (!name.is_empty() && !name.contains(['/', '\\', ':'])).then_some(name)
}

fn shortcuts(
    folder: &GUID,
    desktop: bool,
    entries: &mut Vec<Value>,
    targets: &mut HashMap<String, Target>,
) -> bool {
    let Some(root) = take_string(unsafe { SHGetKnownFolderPath(folder, KF_FLAG_DEFAULT, None) })
    else {
        return false;
    };
    if root.starts_with("\\\\") {
        return false;
    }
    let mut complete = true;
    for result in WalkDir::new(root)
        .max_depth(if desktop { 1 } else { 9 })
        .follow_root_links(false)
    {
        let Ok(file) = result else {
            complete = false;
            continue;
        };
        let path = file.path();
        if !file.file_type().is_file()
            || !path
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("lnk"))
        {
            continue;
        }
        if entries.len() >= LIMIT {
            return false;
        }
        let Some(path) = path.to_str() else { continue };
        let key = key_for(path);
        let name =
            localized_shortcut(file.path()).or_else(|| item(path).as_ref().and_then(display_name));
        entries.push(json!({"key": key, "path": path, "name": name,
            "source": if desktop { "desktop-shortcut" } else { "start-menu" }}));
        targets.insert(key, Target::Shortcut(path.to_owned()));
    }
    complete
}

fn apps_folder(
    entries: &mut Vec<Value>,
    targets: &mut HashMap<String, Target>,
) -> windows::core::Result<()> {
    let folder: IShellItem =
        unsafe { SHGetKnownFolderItem(&FOLDERID_AppsFolder, KF_FLAG_DEFAULT, None)? };
    let items: IEnumShellItems = unsafe { folder.BindToHandler(None, &BHID_EnumItems)? };
    for _ in 0..LIMIT {
        let mut batch = [None];
        unsafe { items.Next(&mut batch, None)? };
        let [Some(entry)] = batch else { break };
        let Ok(properties) = entry.cast::<IShellItem2>() else {
            continue;
        };
        let Some(name) = display_name(&entry) else {
            continue;
        };
        let id = take_string(unsafe { properties.GetString(&PKEY_AppUserModel_ID) });
        if let Some(id) = id.filter(|id| id.contains('!')) {
            if id.len() > 256
                || !id
                    .chars()
                    .all(|ch| ch.is_ascii_alphanumeric() || ".!-_".contains(ch))
            {
                continue;
            }
            let key = key_for(&id);
            targets.insert(key.clone(), Target::Package(id));
            entries.push(json!({"source": "apps-folder", "key": key, "name": name}));
            continue;
        }
        let Some(path) = take_string(unsafe { properties.GetString(&PKEY_Link_TargetParsingPath) })
        else {
            continue;
        };
        let file = Path::new(&path);
        if file.is_absolute()
            && !path.starts_with(['\\', '/'])
            && file
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
        {
            let key = key_for(&path);
            targets.insert(key.clone(), Target::Shortcut(path.clone()));
            entries.push(
                json!({"source": "shell-executable", "key": key, "name": name, "path": path}),
            );
        }
    }
    Ok(())
}

fn catalog() -> Result<Value, &'static str> {
    let mut entries = Vec::new();
    let mut targets = HashMap::new();
    let mut complete = true;
    for (folder, desktop) in [
        (FOLDERID_Programs, false),
        (FOLDERID_CommonPrograms, false),
        (FOLDERID_Desktop, true),
        (FOLDERID_PublicDesktop, true),
    ] {
        complete &= shortcuts(&folder, desktop, &mut entries, &mut targets);
    }
    complete &= apps_folder(&mut entries, &mut targets).is_ok();
    *TARGETS.write().map_err(|_| "Shell catalog unavailable")? = targets;
    Ok(json!({"entries": entries, "complete": complete}))
}

fn target(key: &str) -> Result<Target, &'static str> {
    TARGETS
        .read()
        .map_err(|_| "Shell catalog unavailable")?
        .get(key)
        .cloned()
        .ok_or("Unknown Shell entry")
}

fn activate(target: Target) -> Result<Value, &'static str> {
    let Target::Package(id) = target else {
        return Err("Not a packaged application");
    };
    let manager: IApplicationActivationManager =
        unsafe { CoCreateInstance(&ApplicationActivationManager, None, CLSCTX_LOCAL_SERVER) }
            .map_err(|_| "Application activation unavailable")?;
    unsafe { manager.ActivateApplication(&HSTRING::from(id), PCWSTR::null(), AO_NONE) }
        .map_err(|_| "Packaged application unavailable")?;
    Ok(Value::Null)
}

fn icon(target: &Target) -> Option<Value> {
    let shell_item = match target {
        Target::Shortcut(path) if Path::new(path).is_file() => item(path)?,
        Target::Package(id) => item(&format!(r"shell:AppsFolder\{id}"))?,
        _ => return None,
    };
    let factory = shell_item.cast::<IShellItemImageFactory>().ok()?;
    let bitmap = unsafe { factory.GetImage(SIZE { cx: EDGE, cy: EDGE }, SIIGBF_ICONONLY) }.ok()?;
    let pixels = read_bitmap(bitmap);
    unsafe {
        let _ = DeleteObject(bitmap.into());
    }
    pixels
}

fn read_bitmap(bitmap: HBITMAP) -> Option<Value> {
    let mut details = BITMAP::default();
    let length = size_of::<BITMAP>() as i32;
    if unsafe { GetObjectW(bitmap.into(), length, Some((&raw mut details).cast())) } != length {
        return None;
    }
    let (width, height) = (details.bmWidth, details.bmHeight);
    if !(1..=EDGE).contains(&width) || !(1..=EDGE).contains(&height) {
        return None;
    }
    let mut info = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width,
            biHeight: -height,
            biPlanes: 1,
            biBitCount: 32,
            ..Default::default()
        },
        ..Default::default()
    };
    let mut data = vec![0u8; (width * height * 4) as usize];
    let dc = unsafe { GetDC(None) };
    if dc.is_invalid() {
        return None;
    }
    let rows = unsafe {
        GetDIBits(
            dc,
            bitmap,
            0,
            height as u32,
            Some(data.as_mut_ptr().cast()),
            &mut info,
            DIB_RGB_COLORS,
        )
    };
    unsafe { ReleaseDC(None, dc) };
    (rows == height && data.chunks_exact(4).any(|pixel| pixel[3] != 0))
        .then(|| json!({"width": width, "height": height, "bgra": STANDARD.encode(data)}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shell_handles_only_discovered_packages_and_icon_keys() {
        assert!(target("C:\\Windows\\notepad.exe").is_err());
        assert!(activate(Target::Shortcut("notepad.lnk".into())).is_err());
        assert!(
            serde_json::from_value::<Request>(json!({"action":"icon", "path":"file.exe"})).is_err()
        );
    }

    #[test]
    fn reads_localized_shortcuts_without_loading_external_resources() {
        let dir = tempfile::tempdir().unwrap();
        let ini = dir.path().join("desktop.ini");
        let content = "\u{feff}[LocalizedFileNames]\r\nRemote Desktop Connection.lnk=远程桌面连接\r\nOther.lnk=@\\\\server\\other.dll,-10\r\n";
        std::fs::write(
            ini,
            content
                .encode_utf16()
                .flat_map(u16::to_le_bytes)
                .collect::<Vec<_>>(),
        )
        .unwrap();
        assert_eq!(
            localized_shortcut(&dir.path().join("Remote Desktop Connection.lnk")).as_deref(),
            Some("远程桌面连接")
        );
        assert_eq!(localized_shortcut(&dir.path().join("Other.lnk")), None);
    }

    #[test]
    fn shell_reads_the_installed_system_icon() {
        let _apartment = Apartment::new().unwrap();
        let executable = format!(
            r"{}\System32\notepad.exe",
            std::env::var("SystemRoot").unwrap()
        );
        let image = icon(&Target::Shortcut(executable)).unwrap();
        assert!(image["width"].as_u64().unwrap() >= 32);
        assert_eq!(image["width"], image["height"]);
    }
}
