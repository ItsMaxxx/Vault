/**
 * The address says which note is open: `#<vault>/<note>`, and after a colon the place in it that a link leads to: `:#Heading` or
 * `:<position>`. So the back button, a reload and another tab know it as well.
 * An address from before there were several vaults names none. It means the first one.
 */
export function place() {
  const [, vault = '', note = '', goal = ''] = /^#(?:([\da-f-]{36})\/)?([\da-f-]{36})?(?::(.*))?$/.exec(location.hash) ?? []
  return { vault, note, goal }
}
