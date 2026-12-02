import { useEffect, useState } from "react";

type Result<T> = { status: "ready"; value: T } | { status: "error" | "loading"; value?: undefined };

/** Read identity includes the owner and revision. A new identity cannot paint
 * the previous result, even in the render before effect cleanup. Never log
 * private paths, commit text or plugin payloads on failure. */
export function useContextRead<T>(name: string, read: () => Promise<T>): Result<T> {
  const [result, setResult] = useState<{ read: typeof read; result: Result<T> } | null>(null);
  useEffect(() => {
    let current = true;
    void read().then(value => {
      if (current) setResult({ read, result: { status: "ready", value } });
    }).catch(() => {
      if (!current) return;
      console.warn(`Session context: ${name} unavailable`);
      setResult({ read, result: { status: "error" } });
    });
    return () => { current = false; };
  }, [name, read]);
  return result?.read === read ? result.result : { status: "loading" };
}
