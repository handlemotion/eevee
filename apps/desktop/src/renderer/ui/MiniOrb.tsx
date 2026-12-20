/**
 * Reuses Eevee web's exact `.orb` / `.orb-orange` / `.orb-cyan` / rim art
 * (`apps/server/src/client/styles.css`) at compact sizes for sidebar, header pill,
 * and message rail avatars.
 */
export function MiniOrb({
  size = 'xs',
  live = false,
}: {
  size?: 'sm' | 'xs' | '2xs';
  live?: boolean;
}) {
  const sizeClass = size === 'sm' ? 'orb-sm' : size === '2xs' ? 'orb-2xs' : 'orb-xs';
  return (
    <div
      className={`orb ${sizeClass} select-none pointer-events-none ${live ? 'ring-2 ring-[var(--accent-ring)] ring-offset-1 ring-offset-transparent' : ''}`}
      aria-hidden="true"
    >
      <div className="orb-orange" />
      <div className="orb-cyan" />
      <div className="orb-rim-inner" />
      <div className="orb-rim-outer" />
    </div>
  );
}
