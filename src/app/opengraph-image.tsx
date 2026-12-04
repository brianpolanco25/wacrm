import { ImageResponse } from 'next/og';
import {
  CABBITY_MARK_PATH,
  CABBITY_MARK_VIEWBOX,
} from '@/components/auth/cabbity-logo';

export const runtime = 'edge';
export const alt = 'Cabbity CRM: WhatsApp para todo tu equipo';
export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';

// Same plum and light surface as `.crm-landing` in globals.css.
export default function OpengraphImage() {
  return new ImageResponse(
    <div
      style={{
        width: '100%',
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'center',
        padding: 96,
        background: '#fcfafd',
        color: '#2a2030',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', color: '#6b3a7d' }}>
        <svg width="96" height="96" viewBox={CABBITY_MARK_VIEWBOX} fill="#6b3a7d">
          <path d={CABBITY_MARK_PATH} />
        </svg>
        <div style={{ marginLeft: 24, fontSize: 56, fontWeight: 700 }}>Cabbity CRM</div>
      </div>
      <div style={{ marginTop: 48, fontSize: 80, fontWeight: 700, lineHeight: 1.05 }}>
        Todo tu equipo atiende el mismo WhatsApp
      </div>
    </div>,
    { ...size }
  );
}
