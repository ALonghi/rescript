/**
 * A zero-size anchor at a viewport point, for positioning a floating element
 * (a right-click menu) where the pointer was rather than next to an element.
 */
export function pointAnchor(x: number, y: number) {
  return {
    getBoundingClientRect: () => ({
      x,
      y,
      top: y,
      left: x,
      right: x,
      bottom: y,
      width: 0,
      height: 0,
    }),
  };
}
