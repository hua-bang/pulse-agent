/**
 * A macOS GUI launch (Finder, Dock) or minimal daemon environment may give
 * child shells no LANG. Without a UTF-8 locale, CLIs in a PTY run in the C
 * locale and corrupt CJK/UTF-8 bytes.
 *
 * Only fills the gap: an explicit LC_ALL, LC_CTYPE, or LANG wins.
 */
export function withUtf8Locale(
  env: Record<string, string>,
  os: NodeJS.Platform,
): Record<string, string> {
  if (os === 'win32' || env.LC_ALL || env.LC_CTYPE || env.LANG) return env;
  // en_US.UTF-8 always exists on macOS; glibc and musl always ship C.UTF-8.
  return { ...env, LANG: os === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8' };
}
