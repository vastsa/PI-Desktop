// The same selection drives the isolated CI capture and advisory demo.
function isDesktopUI(path) {
  return typeof path === "string" && /^(?:apps\/desktop\/(?:src|resources|public)\/|packages\/i18n\/|apps\/desktop\/electron\/main\/window-)/.test(path) &&
    /\.(?:[cm]?[jt]sx?|css|scss|html|svg|png|webp|json|rs)$/i.test(path) && !/\.(?:test|spec)\.[jt]sx?$/.test(path);
}
module.exports = { isDesktopUI };
