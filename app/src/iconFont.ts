// Native side of the icon-font seam (web sibling: iconFont.web.ts).
//
// Nothing to do: the font is bundled into the app and registered before any
// icon mounts, so no icon waits on it.
export function loadIconFont(): void {}
