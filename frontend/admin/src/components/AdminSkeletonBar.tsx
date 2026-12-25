type Size = `${number}px` | `${number}%`;

export default function AdminSkeletonBar({
  width = '100%',
  height = '12px',
  part = 'bar',
  hidden = false,
}: {
  width?: Size;
  height?: Size;
  part?: 'bar' | 'label' | 'value' | 'leading';
  hidden?: boolean;
}) {
  return (
    <div class="admin-skeleton-bar" style={{ width, height }} hidden={hidden}>
      <div data-skeleton-part={part} class="admin-skeleton-fill" />
    </div>
  );
}
