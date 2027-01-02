import type { LookupAddress } from "node:dns";
import { beforeEach, describe, expect, it, vi } from "vitest";

const resolver = vi.hoisted(() => ({ run: async (): Promise<LookupAddress[]> => [] }));
vi.mock("node:dns/promises", () => ({ lookup: () => resolver.run() }));

const { downloadGeneratedImage, MAX_IMAGE_BYTES, imageError } = await import("./download.js");
const png = new Uint8Array([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82,
  0, 0, 0, 1, 0, 0, 0, 1,
]);

describe("generated image URL downloads", () => {
  const fakeIpAnswer = [{ address: "198.18.0.10", family: 4 }];

  beforeEach(() => {
    resolver.run = async () => [];
  });

  it("uses the proxy-aware fetch for an explicitly allowed fake-IP answer", async () => {
    resolver.run = async () => fakeIpAnswer;
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(png, { headers: { "content-length": String(png.length) } }),
    );
    await expect(
      downloadGeneratedImage("https://images.example.test/result.png", new AbortController().signal, {
        allowFakeIp: true,
        fetchImpl,
      }),
    ).resolves.toEqual(Buffer.from(png));
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(String(url)).toBe("https://images.example.test/result.png");
    expect(init?.redirect).toBe("error");
  });

  it.each(["IMAGE_AUTH_FAILED", "IMAGE_HTTP_503", "socket failed"])("classifies fake-IP transport failure %s as a download failure", async (code) => {
    resolver.run = async () => fakeIpAnswer;
    const fetchImpl: typeof fetch = async () => {
      throw code.startsWith("IMAGE_") ? imageError(code) : new Error(code);
    };
    await expect(
      downloadGeneratedImage("https://images.example.test/result.png", new AbortController().signal, {
        allowFakeIp: true, fetchImpl,
      }),
    ).rejects.toMatchObject({ message: "IMAGE_DOWNLOAD_FAILED", errorCode: "IMAGE_DOWNLOAD_FAILED" });
  });

  it("classifies a fake-IP non-success response as a download failure", async () => {
    resolver.run = async () => fakeIpAnswer;
    await expect(
      downloadGeneratedImage("https://images.example.test/result.png", new AbortController().signal, {
        allowFakeIp: true, fetchImpl: async () => new Response("image host failure", { status: 401 }),
      }),
    ).rejects.toMatchObject({ errorCode: "IMAGE_DOWNLOAD_FAILED" });
  });

  it("preserves the fake-IP download size limit and abort signal", async () => {
    resolver.run = async () => fakeIpAnswer;
    const url = "https://images.example.test/result.png";
    await expect(downloadGeneratedImage(url, new AbortController().signal, {
      allowFakeIp: true, fetchImpl: async () => new Response(png, { headers: { "content-length": String(MAX_IMAGE_BYTES + 1) } }),
    })).rejects.toMatchObject({ errorCode: "IMAGE_TOO_LARGE" });
    const controller = new AbortController();
    const fetchImpl: typeof fetch = async () => {
      controller.abort();
      throw new Error("socket failed");
    };
    await expect(downloadGeneratedImage(url, controller.signal, {
      allowFakeIp: true, fetchImpl,
    })).rejects.toMatchObject({ name: "AbortError" });
  });

  it("reports DNS errors as download failures without leaking the URL or resolver message", async () => {
    resolver.run = async () => {
      throw new Error("private resolver details");
    };
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(
      downloadGeneratedImage("https://images.example.test/result.png?secret=fixture", new AbortController().signal, { fetchImpl }),
    ).rejects.toMatchObject({ message: "IMAGE_DOWNLOAD_FAILED", errorCode: "IMAGE_DOWNLOAD_FAILED" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("preserves cancellation during DNS resolution", async () => {
    const controller = new AbortController();
    resolver.run = async () => {
      controller.abort();
      throw new Error("resolver failure");
    };
    await expect(
      downloadGeneratedImage("https://images.example.test/result.png", controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("keeps fake-IP answers blocked without the explicit opt-in", async () => {
    resolver.run = async () => fakeIpAnswer;
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(
      downloadGeneratedImage("https://images.example.test/result.png", new AbortController().signal, {
        fetchImpl,
      }),
    ).rejects.toMatchObject({ errorCode: "IMAGE_UNSAFE_URL" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("accepts a private answer, because the generator is the user's own service", async () => {
    // The URL comes from the provider's response, but the provider is one the
    // user configured, and a self-hosted generator (ComfyUI, SD-WebUI) hands
    // back its own LAN address. It is dialed through the pinned path instead of
    // the proxy-aware fetch, and the address policy no longer refuses it.
    resolver.run = async () => [
      { address: "127.0.0.1", family: 4 },
    ];
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(
      downloadGeneratedImage("http://127.0.0.1:1/view.png", new AbortController().signal, {
        allowFakeIp: true,
        fetchImpl,
      }),
    ).rejects.not.toMatchObject({ errorCode: "IMAGE_UNSAFE_URL" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("keeps cloud metadata blocked even when fake-IP is allowed", async () => {
    resolver.run = async () => [
      { address: "169.254.169.254", family: 4 },
    ];
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(
      downloadGeneratedImage("https://images.example.test/result.png", new AbortController().signal, {
        allowFakeIp: true,
        fetchImpl,
      }),
    ).rejects.toMatchObject({ errorCode: "IMAGE_UNSAFE_URL" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("uses proxy-aware fetch when the session route is proxied even with a public DNS answer", async () => {
    resolver.run = async () => [{ address: "93.184.216.34", family: 4 }];
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(png, { headers: { "content-length": String(png.length) } }),
    );
    await expect(
      downloadGeneratedImage("https://images.example.test/result.png", new AbortController().signal, {
        routeImpl: async () => "PROXY 127.0.0.1:7890",
        fetchImpl,
      }),
    ).resolves.toEqual(Buffer.from(png));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(String(url)).toBe("https://images.example.test/result.png");
    expect(init?.redirect).toBe("error");
  });

  it("uses proxy-aware fetch on a PAC proxy-with-direct-fallback route after strict DNS validation", async () => {
    resolver.run = async () => [{ address: "93.184.216.34", family: 4 }];
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(png, { headers: { "content-length": String(png.length) } }),
    );
    await expect(
      downloadGeneratedImage("https://images.example.test/result.png", new AbortController().signal, {
        routeImpl: async () => "PROXY 127.0.0.1:7890; DIRECT",
        fetchImpl,
      }),
    ).resolves.toEqual(Buffer.from(png));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("still blocks fake-IP without opt-in on a PAC proxy-with-direct-fallback route", async () => {
    resolver.run = async () => fakeIpAnswer;
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(
      downloadGeneratedImage("https://images.example.test/result.png", new AbortController().signal, {
        routeImpl: async () => "PROXY 127.0.0.1:7890; DIRECT",
        fetchImpl,
      }),
    ).rejects.toMatchObject({ errorCode: "IMAGE_UNSAFE_URL" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("delegates to proxy-aware fetch when local DNS fails on a proxied route", async () => {
    resolver.run = async () => {
      throw new Error("ENOTFOUND");
    };
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(png, { headers: { "content-length": String(png.length) } }),
    );
    await expect(
      downloadGeneratedImage("https://images.example.test/result.png", new AbortController().signal, {
        routeImpl: async () => "SOCKS5 127.0.0.1:1080",
        fetchImpl,
      }),
    ).resolves.toEqual(Buffer.from(png));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("still blocks cloud metadata literals and DNS answers on a proxied route", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(
      downloadGeneratedImage("http://169.254.169.254/latest/meta-data/", new AbortController().signal, {
        routeImpl: async () => "PROXY 127.0.0.1:7890",
        fetchImpl,
      }),
    ).rejects.toMatchObject({ errorCode: "IMAGE_UNSAFE_URL" });

    resolver.run = async () => [{ address: "169.254.169.254", family: 4 }];
    await expect(
      downloadGeneratedImage("https://images.example.test/result.png", new AbortController().signal, {
        routeImpl: async () => "PROXY 127.0.0.1:7890",
        fetchImpl,
      }),
    ).rejects.toMatchObject({ errorCode: "IMAGE_UNSAFE_URL" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("keeps DIRECT routes on the pinned direct path", async () => {
    resolver.run = async () => [{ address: "127.0.0.1", family: 4 }];
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(
      downloadGeneratedImage("http://127.0.0.1:1/view.png", new AbortController().signal, {
        routeImpl: async () => "DIRECT",
        fetchImpl,
      }),
    ).rejects.toMatchObject({ errorCode: "IMAGE_DOWNLOAD_FAILED" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
