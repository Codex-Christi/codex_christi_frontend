import { PRODUCT_SHARE_IMAGE_SIZE } from './productShareImage';

export default function ProductShareCard({ title, photo }: { title: string; photo?: string }) {
  return (
    <div
      style={{ ...PRODUCT_SHARE_IMAGE_SIZE, display: 'flex', background: '#090909', color: '#fff' }}
    >
      {photo && (
        <div
          style={{
            width: 630,
            height: 630,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          {/* ImageResponse needs a native image; this is not a browser gallery image. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={photo} alt={title} width={566} height={566} />
        </div>
      )}
      <div
        style={{
          display: 'flex',
          flex: 1,
          flexDirection: 'column',
          justifyContent: 'center',
          padding: 40,
          gap: 30,
        }}
      >
        <div style={{ fontSize: 23, color: '#a8caff' }}>CODEX CHRISTI SHOP</div>
        <div
          style={{
            display: 'flex',
            fontSize: title.length > 100 ? 38 : 48,
            fontWeight: 700,
            lineHeight: 1.16,
            wordBreak: 'break-word',
          }}
        >
          {title.slice(0, 200)}
        </div>
        <div style={{ fontSize: 21, color: '#d4d4d4' }}>codexchristi.shop</div>
      </div>
    </div>
  );
}
