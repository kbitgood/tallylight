const utf8 = new TextEncoder();
export const base64url = (data: Uint8Array) =>
  btoa(String.fromCharCode(...data))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
const decode = (encoded: string) =>
  Uint8Array.from(
    atob(encoded.replaceAll("-", "+").replaceAll("_", "/")),
    (c) => c.charCodeAt(0),
  );

export const nonce = (n = 32) =>
  base64url(crypto.getRandomValues(new Uint8Array(n)));
export async function digest(text: string) {
  return base64url(
    new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(text))),
  );
}
function importKey(encoded: string) {
  const data = decode(encoded);
  if (data.length !== 32) throw new Error("Invalid Worker key");
  return crypto.subtle.importKey("raw", data, "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}

// A random IV and a distinct, authenticated purpose bind every ciphertext to its intended use.
export async function seal(key: string, value: string, context: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: utf8.encode(context) },
    await importKey(key),
    utf8.encode(value),
  );
  return base64url(iv) + "." + base64url(new Uint8Array(ciphertext));
}
export async function unseal(key: string, ciphertext: string, context: string) {
  const [iv, body, extra] = ciphertext.split(".");
  if (!iv || !body || extra !== undefined)
    throw new Error("Malformed envelope");
  const clear = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: decode(iv), additionalData: utf8.encode(context) },
    await importKey(key),
    decode(body),
  );
  return new TextDecoder().decode(clear);
}
