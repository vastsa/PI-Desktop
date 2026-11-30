import { useEffect, useState } from "react";

type Result<T> = { status: "ready"; value: T } | { status: "error"; errorCode?: string } | { status: "loading" };

/** Read identity includes the owner and revision. A new identity cannot paint
 * the previous result, even in the render before effect cleanup. Never log
 * private paths, commit text or plugin payloads on failure. */
export function useContextRead<T>(name: string, read: () => Promise<T>): Result<T> {
  const [result, setResult] = useState<{ read: typeof read; result: Result<T> } | null>(null);
  useEffect(() => {
    let current = true;
    void read().then(value => {
      if (current) setResult({ read, result: { status: "ready", value } });
    }).catch((error: unknown) => {
      if (!current) return;
      console.warn(`Session context: ${name} unavailable`);
      const errorCode = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
      setResult({ read, result: { status: "error", errorCode } });
    });
    return () => { current = false; };
  }, [name, read]);
  return result?.read === read ? result.result : { status: "loading" };
}
