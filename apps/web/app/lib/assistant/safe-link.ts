/**
 * The address of a link in the model's text, or undefined when the text must stay plain. Only web pages, e-mail and
 * the site's own paths; the model repeats names from the data, which anybody can influence. A browser drops a tab
 * or a new line inside an address and reads „\“ as „/“, so an address with any of them is not what it seems.
 */
export function safeHref(address: string): string | undefined {
  if (/[\u0000-\u0020\u007f-\u00a0\u2028\u2029\\]/.test(address)) return undefined;
  if (address.startsWith('/')) return address.startsWith('//') ? undefined : address;
  if (!/^(https?:\/\/|mailto:)/i.test(address)) return undefined;
  try {
    // „https://sigma.example@other.example“ leads to the second.
    return new URL(address).username ? undefined : address;
  } catch {
    return undefined;
  }
}
