import { expect, test } from "bun:test";
import { DpapiVault } from "./e2e/dpapi-vault.ts";

const windowsOnly = test.skipIf(process.platform !== "win32");

windowsOnly("the test vault returns what it sealed: text, Korean, emoji, an empty value and a long value", async () => {
  const vault = new DpapiVault();
  const values = { plain: "token-1", korean: "바라 연결 토큰", emoji: "\u{1F511}", empty: "", long: "가".repeat(100_000) };
  for (const [key, value] of Object.entries(values)) await vault.set(key, value);
  for (const [key, value] of Object.entries(values)) expect(await vault.get(key)).toBe(value);
  await vault.delete("plain");
  expect(await vault.get("plain")).toBeNull();
  expect(await vault.get("never-set")).toBeNull();
});

windowsOnly("the test vault keeps DPAPI ciphertext, which Windows PowerShell opens as the same user", async () => {
  const vault = new DpapiVault();
  await vault.set("key", "바라 secret");
  const sealed = (vault as unknown as { encrypted: Map<string, Uint8Array> }).encrypted.get("key")!;
  expect(Buffer.from(sealed).includes(Buffer.from("바라 secret"))).toBe(false);
  const script = "Add-Type -AssemblyName System.Security; $sealed=[Convert]::FromBase64String([Console]::In.ReadToEnd()); " +
    "[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect($sealed,$null,'CurrentUser'))";
  const child = Bun.spawn(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script],
    { stdin: new TextEncoder().encode(Buffer.from(sealed).toString("base64")), stdout: "pipe", stderr: "ignore", windowsHide: true });
  const output = await new Response(child.stdout).text();
  expect(await child.exited).toBe(0);
  expect(Buffer.from(output.trim(), "base64").toString("utf8")).toBe("바라 secret");
}, 30_000);
