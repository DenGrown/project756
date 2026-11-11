/**
 * Clipboard helper shared by the copied controls.
 *
 * `navigator.clipboard` is only available in a secure context, while the
 * operator panel may be opened over plain http on a LAN address. Keep the
 * hidden-textarea fallback so copying still works there.
 */
export async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    return;
  } catch {
    /* fall through to the legacy path */
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  try {
    document.execCommand('copy');
  } catch {
    /* nothing else to try */
  }
  document.body.removeChild(area);
}
