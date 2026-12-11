/** Presentation only; route security and authenticated reads remain with each page. */
export type AdminSkeletonVariant = 'table' | 'form' | 'detail' | 'settings' | 'preview' | 'inline';
export function adminSkeletonDimensions(variant: AdminSkeletonVariant) {
  return {
    leading: {
      inlineSize: variant === 'preview' ? '100%' : '40px',
      blockSize: variant === 'preview' ? '360px' : '40px',
    },
    label: { inlineSize: variant === 'form' ? '40%' : '65%', blockSize: '16px' },
    value: { inlineSize: variant === 'form' ? '100%' : '90%', blockSize: variant === 'form' ? '36px' : '12px' },
  } as const;
}
