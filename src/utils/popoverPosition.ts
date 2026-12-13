export type PopoverPlacement = 'top' | 'bottom';

export interface PopoverPositionInput {
  anchorCenterX: number;
  anchorTop: number;
  anchorBottom: number;
  preferredPlacement: PopoverPlacement;
  popoverWidth: number;
  popoverHeight: number;
  viewportLeft: number;
  viewportTop: number;
  viewportWidth: number;
  viewportHeight: number;
  headerBottom?: number;
  gap?: number;
}

export interface PopoverPositionResult {
  left: number;
  top: number;
  maxHeight: number;
  placement: PopoverPlacement;
}

const MIN_USABLE_HEIGHT = 64;

/**
 * Compute popover coordinates strictly outside the vertical [anchorTop, anchorBottom]
 * range of the highlighted phrase unless the selection itself fills the viewport.
 */
export function computePopoverPosition({
  anchorCenterX,
  anchorTop,
  anchorBottom,
  preferredPlacement,
  popoverWidth,
  popoverHeight,
  viewportLeft,
  viewportTop,
  viewportWidth,
  viewportHeight,
  headerBottom,
  gap = 10
}: PopoverPositionInput): PopoverPositionResult {
  const margin = viewportWidth < 400 ? 10 : 12;
  const safeWidth = Math.max(0, popoverWidth);
  const safeHeight = Math.ceil(Math.max(1, popoverHeight));

  const minLeft = viewportLeft + margin;
  const maxLeft = Math.max(minLeft, viewportLeft + viewportWidth - safeWidth - margin);
  const left = Math.round(Math.max(minLeft, Math.min(anchorCenterX - safeWidth / 2, maxLeft)));

  const effectiveHeaderBottom = headerBottom ?? viewportTop + 48;
  const topSafeMin = Math.ceil(Math.max(viewportTop + margin, effectiveHeaderBottom + 6));
  const bottomSafeMax = Math.floor(viewportTop + viewportHeight - margin);

  const maxBottomAbove = Math.floor(Math.min(bottomSafeMax, anchorTop - gap));
  const spaceAbove = Math.max(0, maxBottomAbove - topSafeMin);

  const minTopBelow = Math.ceil(Math.max(topSafeMin, anchorBottom + gap));
  const spaceBelow = Math.max(0, bottomSafeMax - minTopBelow);

  let placement: PopoverPlacement;
  const fitsAbove = safeHeight <= spaceAbove;
  const fitsBelow = safeHeight <= spaceBelow;

  if (fitsAbove && fitsBelow) {
    placement = preferredPlacement;
  } else if (preferredPlacement === 'top' && fitsAbove) {
    placement = 'top';
  } else if (preferredPlacement === 'bottom' && fitsBelow) {
    placement = 'bottom';
  } else if (fitsAbove) {
    placement = 'top';
  } else if (fitsBelow) {
    placement = 'bottom';
  } else {
    placement = spaceAbove >= spaceBelow ? 'top' : 'bottom';
  }

  if (placement === 'top' && spaceAbove >= MIN_USABLE_HEIGHT) {
    const renderedHeight = Math.min(safeHeight, spaceAbove);
    return {
      left,
      top: Math.max(topSafeMin, maxBottomAbove - renderedHeight),
      maxHeight: spaceAbove,
      placement: 'top'
    };
  }

  if (placement === 'bottom' && spaceBelow >= MIN_USABLE_HEIGHT) {
    return {
      left,
      top: minTopBelow,
      maxHeight: spaceBelow,
      placement: 'bottom'
    };
  }

  if (spaceAbove > 24 && spaceAbove >= spaceBelow) {
    const renderedHeight = Math.min(safeHeight, spaceAbove);
    return {
      left,
      top: Math.max(topSafeMin, maxBottomAbove - renderedHeight),
      maxHeight: Math.max(MIN_USABLE_HEIGHT, spaceAbove),
      placement: 'top'
    };
  }

  if (spaceBelow > 24) {
    return {
      left,
      top: minTopBelow,
      maxHeight: Math.max(MIN_USABLE_HEIGHT, spaceBelow),
      placement: 'bottom'
    };
  }

  // Fallback only when a huge multi-line selection spans essentially the entire viewport height.
  const availableViewport = Math.max(MIN_USABLE_HEIGHT, bottomSafeMax - topSafeMin);
  return {
    left,
    top: topSafeMin,
    maxHeight: availableViewport,
    placement
  };
}
