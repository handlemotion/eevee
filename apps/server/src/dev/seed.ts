import type { D1Database } from '@cloudflare/workers-types';
import { FINAL_SCREEN_KEY, type InputField, type McpConnectRequestView, type PaymentApprovalMeta } from '@eevee/shared';
import { ensureD1Columns } from '../db-schema.js';

const MIN = 60_000;
const HOUR = 60 * MIN;

type SeedMessage = {
  id?: string;
  role: 'user' | 'assistant';
  text: string;
  source?: 'text' | 'voice' | 'proactive';
  meta?: Record<string, unknown>;
  ago: number;
};

const LINEAR_MCP_REQUEST: Omit<McpConnectRequestView, 'createdAt'> = {
  id: 'dev-mcp-req-linear',
  presetId: 'linear',
  connectionId: 'dev-mcp-linear',
  name: 'Linear',
  url: 'https://mcp.linear.app/mcp',
  faviconUrl: 'https://linear.app',
  description: 'Issues, projects, and cycles',
  authMode: 'auto',
};

// Minimal valid 1-page PDF for dev preview downloads.
const SEED_TICKET_PDF_DATA_URL =
  'data:application/pdf;base64,' +
  btoa(
    '%PDF-1.4\n1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj\n' +
      '2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj\n' +
      '3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 360 180] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>endobj\n' +
      '4 0 obj<< /Length 75 >>stream\nBT /F1 14 Tf 24 120 Td (United Airlines - SFO to EWR) Tj 0 -24 Td (Confirmation #UA-849201 - Gate B14) Tj ET\nendstream\nendobj\n' +
      '5 0 obj<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>endobj\n' +
      'xref\n0 6\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \n0000000241 00000 n \n0000000366 00000 n \n' +
      'trailer<< /Size 6 /Root 1 0 R >>\nstartxref\n436\n%%EOF\n',
  );

const WATER_BILL_SVG = `data:image/svg+xml;utf8,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="320" viewBox="0 0 480 320" font-family="system-ui,sans-serif">
    <rect width="480" height="320" fill="#f4f1ea"/>
    <rect width="480" height="56" fill="#0f5c7a"/>
    <text x="24" y="36" font-size="20" font-weight="600" fill="#ffffff">Boleta de agua</text>
    <text x="24" y="100" font-size="14" fill="#6b6b6b">Número de cuenta</text>
    <text x="24" y="126" font-size="22" font-weight="600" fill="#1a1a1a">0000 0000 0000 0000</text>
    <text x="24" y="182" font-size="14" fill="#6b6b6b">Bimestre 5, 2026</text>
    <text x="24" y="222" font-size="30" font-weight="600" fill="#1a1a1a">$612.00</text>
  </svg>`,
)}`;

const FLIGHT_SCREENSHOT_SVG = `data:image/svg+xml;utf8,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360">
    <rect width="640" height="360" fill="#fafafa"/>
    <rect x="0" y="0" width="640" height="46" fill="#ffffff"/>
    <line x1="0" y1="46" x2="640" y2="46" stroke="#ececef"/>
    <text x="24" y="28" font-family="system-ui,sans-serif" font-size="13" font-weight="600" fill="#141416">SFO → EWR · Thu Nov 12 · Nonstop</text>
    <rect x="24" y="66" width="592" height="72" rx="12" fill="#ffffff" stroke="#e8e8ec"/>
    <text x="44" y="96" font-family="system-ui,sans-serif" font-size="15" font-weight="600" fill="#141416">8:05 AM – 4:41 PM · United</text>
    <text x="44" y="118" font-family="system-ui,sans-serif" font-size="12" fill="#71717a">Nonstop · 5h 36m · Carry-on included</text>
    <text x="536" y="106" font-family="system-ui,sans-serif" font-size="16" font-weight="700" fill="#16a34a">$321</text>
    <rect x="24" y="152" width="592" height="72" rx="12" fill="#ffffff" stroke="#e8e8ec"/>
    <text x="44" y="182" font-family="system-ui,sans-serif" font-size="15" font-weight="600" fill="#141416">10:30 AM – 7:08 PM · Alaska</text>
    <text x="44" y="204" font-family="system-ui,sans-serif" font-size="12" fill="#71717a">Nonstop · 5h 38m · Main cabin</text>
    <text x="536" y="192" font-family="system-ui,sans-serif" font-size="16" font-weight="600" fill="#141416">$368</text>
    <rect x="24" y="238" width="592" height="72" rx="12" fill="#ffffff" stroke="#e8e8ec"/>
    <text x="44" y="268" font-family="system-ui,sans-serif" font-size="15" font-weight="600" fill="#141416">1:15 PM – 9:52 PM · United</text>
    <text x="44" y="290" font-family="system-ui,sans-serif" font-size="12" fill="#71717a">Nonstop · 5h 37m · Carry-on included</text>
    <text x="536" y="278" font-family="system-ui,sans-serif" font-size="16" font-weight="600" fill="#141416">$394</text>
  </svg>`,
)}`;

/** Eevee's Machine as the flight task left it: Chrome filling the 1440x900 screen. */
const FLIGHT_FINAL_SCREEN_SVG = `data:image/svg+xml;utf8,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="1440" height="900" viewBox="0 0 1440 900" font-family="system-ui,sans-serif">
    <rect width="1440" height="900" fill="#ffffff"/>
    <rect width="1440" height="44" fill="#d3e3fd"/>
    <path d="M12 44V20a10 10 0 0 1 10-10h230a10 10 0 0 1 10 10v24z" fill="#ffffff"/>
    <text x="34" y="33" font-size="14" fill="#1f1f1f">Trip confirmed | United</text>
    <rect x="120" y="52" width="1200" height="34" rx="17" fill="#eef2fa"/>
    <text x="144" y="75" font-size="15" fill="#1f1f1f">united.com/trips/confirmation</text>
    <rect y="94" width="1440" height="84" fill="#0033a0"/>
    <text x="120" y="146" font-size="28" font-weight="700" fill="#ffffff">UNITED</text>
    <text x="120" y="270" font-size="44" font-weight="700" fill="#141416">You're going to Newark</text>
    <text x="120" y="316" font-size="22" fill="#52525b">Confirmation number UA-849201</text>
    <rect x="120" y="364" width="1200" height="200" rx="16" fill="#f7f8fb" stroke="#dfe3ec"/>
    <text x="160" y="430" font-size="30" font-weight="600" fill="#141416">8:05 AM  SFO  →  4:41 PM  EWR</text>
    <text x="160" y="476" font-size="20" fill="#52525b">Thu, Nov 12 · Nonstop · 5h 36m · Carry-on included</text>
    <text x="160" y="520" font-size="20" fill="#52525b">Total paid</text>
    <text x="280" y="520" font-size="20" font-weight="700" fill="#141416">$321.00</text>
  </svg>`,
)}`;

/** Inline SVG OG preview art for dev seed link cards (loads offline with zero external flakiness). */
const RESPEAKER_OG_SVG = `data:image/svg+xml;utf8,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="314" viewBox="0 0 600 314" font-family="system-ui,sans-serif">
    <defs>
      <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="#111827"/>
        <stop offset="100%" stop-color="#1e293b"/>
      </linearGradient>
    </defs>
    <rect width="600" height="314" fill="url(#bg)"/>
    <circle cx="430" cy="157" r="96" fill="#0ea5e9" fill-opacity="0.16"/>
    <circle cx="430" cy="157" r="62" fill="#22c55e" fill-opacity="0.22" stroke="#4ade80" stroke-width="2"/>
    <circle cx="404" cy="157" r="10" fill="#e2e8f0"/>
    <circle cx="456" cy="157" r="10" fill="#e2e8f0"/>
    <text x="48" y="132" font-size="28" font-weight="700" fill="#ffffff">ReSpeaker Lite</text>
    <text x="48" y="168" font-size="16" fill="#cbd5e1">XIAO ESP32-S3 · Dual Mic Array</text>
    <text x="48" y="202" font-size="14" fill="#4ade80">Echo cancellation · 3m far-field</text>
  </svg>`,
)}`;

/** A shop's page as Eevee's Machine would capture it. */
const shopScreenshot = (shop: string, item: string, price: string, color: string) =>
  `data:image/svg+xml;utf8,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400" viewBox="0 0 640 400" font-family="system-ui,sans-serif">
      <rect width="640" height="400" fill="#ffffff"/>
      <rect width="640" height="56" fill="${color}"/>
      <text x="24" y="36" font-size="22" font-weight="700" fill="#ffffff">${shop}</text>
      <rect x="24" y="80" width="200" height="200" rx="12" fill="#f1f1f4"/>
      <circle cx="124" cy="180" r="52" fill="#27272a"/>
      <circle cx="124" cy="180" r="24" fill="#71717a"/>
      <text x="248" y="112" font-size="20" font-weight="600" fill="#141416">${item}</text>
      <text x="248" y="156" font-size="30" font-weight="700" fill="#141416">${price}</text>
      <rect x="248" y="184" width="160" height="44" rx="22" fill="${color}"/>
    </svg>`,
  )}`;

/** A photo of the wall the shelf goes on, sent as a reply with no text. */
const WALL_PHOTO_SVG = `data:image/svg+xml;utf8,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="300" viewBox="0 0 480 300">
    <rect width="480" height="300" fill="#d9cfc1"/>
    <rect y="232" width="480" height="68" fill="#a98863"/>
    <rect y="224" width="480" height="8" fill="#f3eee6"/>
    <rect x="112" y="168" width="256" height="64" rx="6" fill="#7d8f83"/>
    <rect x="176" y="48" width="128" height="84" fill="#f7f4ee" stroke="#5d4a36" stroke-width="5"/>
  </svg>`,
)}`;

/** Natural, chronologically ordered conversation showcasing images, PDFs, links, tasks, MCP, and payments. */
const MESSAGES: SeedMessage[] = [
  {
    role: 'user',
    text: 'can you check nonstop flights sfo to ewr for thu nov 12',
    ago: 2 * HOUR,
  },
  {
    id: 'flight-options',
    role: 'assistant',
    text: 'best nonstop is united 8:05 am for $321, want me to grab it?',
    meta: {
      images: [
        {
          id: 'seed-flights-img',
          title: 'SFO to EWR Nonstop Flights',
          mimeType: 'image/svg+xml',
          url: FLIGHT_SCREENSHOT_SVG,
        },
      ],
    },
    ago: 2 * HOUR - 3 * MIN,
  },
  {
    role: 'user',
    text: 'yeah book the 8:05',
    meta: {
      replyTo: {
        id: 'flight-options',
        role: 'assistant',
        text: 'best nonstop is united 8:05 am for $321, want me to grab it?',
      },
    },
    ago: 2 * HOUR - 5 * MIN,
  },
  {
    id: 'booking-confirmation',
    role: 'assistant',
    text: "booked, confirmation #UA-849201. here's your boarding pass:",
    meta: {
      files: [
        {
          id: 'seed-ticket-pdf',
          title: 'United Boarding Pass.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 248_320,
          taskId: '__SEED_TASK_0__',
          artifactId: '__SEED_TASK_0__-art-pdf',
        },
      ],
    },
    ago: 2 * HOUR - 8 * MIN,
  },
  {
    role: 'user',
    text: 'put the whole trip in one doc for me',
    ago: 2 * HOUR - 10 * MIN,
  },
  {
    role: 'assistant',
    text: 'here you go:',
    meta: {
      files: [
        {
          id: 'seed-trip-doc',
          title: 'Newark trip.md',
          mimeType: 'text/markdown',
          taskId: '__SEED_TASK_0__',
          artifactId: '__SEED_TASK_0__-art-3',
        },
      ],
    },
    ago: 2 * HOUR - 11 * MIN,
  },
  // Replies of every kind: each side to each side, under their parent and quoted, short, long and only a photo.
  {
    id: 'shelf-width',
    role: 'user',
    text: 'the shelf wall is 84 cm wide',
    ago: 75 * MIN,
  },
  {
    role: 'assistant',
    text: 'got it. oak or white?',
    meta: { replyTo: { id: 'shelf-width', role: 'user', text: 'the shelf wall is 84 cm wide' } },
    ago: 74 * MIN,
  },
  {
    role: 'user',
    text: 'oak',
    meta: { replyTo: { id: 'shelf-width', role: 'user', text: 'the shelf wall is 84 cm wide' } },
    ago: 73 * MIN + 30_000,
  },
  {
    role: 'user',
    text: 'and no visible screws',
    meta: { replyTo: { id: 'shelf-width', role: 'user', text: 'the shelf wall is 84 cm wide' } },
    ago: 73 * MIN,
  },
  {
    id: 'shelf-options',
    role: 'assistant',
    text: 'found three that fit, the cheapest is $49. does it need to hold more than 10 kg?',
    ago: 72 * MIN,
  },
  {
    id: 'store-hours',
    role: 'user',
    text: 'what time does the store close today',
    ago: 71 * MIN,
  },
  {
    role: 'assistant',
    text: '9 pm',
    ago: 70 * MIN,
  },
  {
    role: 'assistant',
    text: 'the $49 one ships in two weeks, so pick it up in store if you want it this weekend',
    meta: { replyTo: { id: 'shelf-options', role: 'assistant', text: 'found three that fit, the cheapest is $49. does it need to hold more than 10 kg?' } },
    ago: 69 * MIN,
  },
  {
    id: 'shelf-load',
    role: 'user',
    text: 'the cheapest one is fine, but it has to hold a record player and about forty records, so more than 10 kg for sure. can you check how it mounts too? the wall is old plaster and i really do not want to drill it twice',
    meta: { replyTo: { id: 'shelf-options', role: 'assistant', text: 'found three that fit, the cheapest is $49. does it need to hold more than 10 kg?' } },
    ago: 68 * MIN,
  },
  {
    id: 'wall-photo',
    role: 'assistant',
    text: 'can you send me a photo of the wall?',
    ago: 67 * MIN,
  },
  {
    role: 'user',
    text: '[attachment]',
    meta: { images: [{ id: 'seed-wall', title: 'Wall', url: WALL_PHOTO_SVG }], replyTo: { id: 'wall-photo', role: 'assistant', text: 'can you send me a photo of the wall?' } },
    ago: 66 * MIN,
  },
  {
    role: 'assistant',
    text: 'perfect, that is a solid wall',
    meta: { replyTo: { id: 'wall-photo', role: 'assistant', text: 'can you send me a photo of the wall?' } },
    ago: 65 * MIN + 30_000,
  },
  {
    role: 'user',
    text: 'ok going tomorrow then',
    meta: { replyTo: { id: 'store-hours', role: 'user', text: 'what time does the store close today' } },
    ago: 65 * MIN,
  },
  {
    id: 'shelf-mount',
    role: 'assistant',
    text: 'yes, it holds 25 kg, so the record player and the records are fine. for old plaster use two hollow-wall anchors, not the plugs that come in the box. mark both holes with a level first and you only drill once.',
    meta: { replyTo: { id: 'shelf-load', role: 'user', text: 'the cheapest one is fine, but it has to hold a record player and about forty records, so more than 10 kg for sure. can you check how it mounts too? the wall is old plaster and i really do not want to drill it twice' } },
    ago: 64 * MIN,
  },
  {
    role: 'user',
    text: 'hi',
    meta: { replyTo: { id: 'shelf-load', role: 'user', text: 'the cheapest one is fine, but it has to hold a record player and about forty records, so more than 10 kg for sure. can you check how it mounts too? the wall is old plaster and i really do not want to drill it twice' } },
    ago: 63 * MIN,
  },
  {
    role: 'user',
    text: 'that photo is the wall by the window',
    meta: { replyTo: { id: 'wall-photo', role: 'assistant', text: 'can you send me a photo of the wall?' } },
    ago: 62 * MIN,
  },
  {
    id: 'wall-corner',
    role: 'assistant',
    text: 'and the corner next to it?',
    ago: 61 * MIN,
  },
  {
    role: 'user',
    text: '[attachment]',
    meta: { images: [{ id: 'seed-corner-1', title: 'Corner', url: WALL_PHOTO_SVG }, { id: 'seed-corner-2', title: 'Corner, closer', url: WALL_PHOTO_SVG }], replyTo: { id: 'wall-corner', role: 'assistant', text: 'and the corner next to it?' } },
    ago: 60 * MIN,
  },
  {
    role: 'user',
    text: 'putting u in hardware like an alexa, can u find the best pieces at a good price? luisa will design the speaker shell',
    ago: 38 * MIN,
  },
  {
    id: 'hardware-builds',
    role: 'assistant',
    text:
      'love that, especially with luisa designing the shell. two solid builds:\n' +
      '- budget (~$25): ESP32-S3 + INMP441 mic + MAX98357A amp + 4-ohm speaker, tiny and easy to hide\n' +
      '- better far-field voice (~$55): Seeed ReSpeaker Lite with XIAO ESP32-S3, dual mics with echo cancellation up to 3m\n\n' +
      'let me know if you want a tiny LED ring or round screen so she can factor it into the shape.',
    meta: {
      links: [
        {
          id: 'seed-link-respeaker',
          url: 'https://www.seeedstudio.com/ReSpeaker-Lite-p-5928.html',
          title: 'ReSpeaker Lite Voice Assistant Kit with XIAO ESP32-S3',
          description: 'Dual-microphone array with XMOS XU316 noise & echo cancellation (~$54 USD)',
          siteName: 'Seeed Studio',
          imageUrl: RESPEAKER_OG_SVG,
        },
        {
          id: 'seed-link-esp32',
          url: 'https://www.amazon.com.mx/s?k=ESP32-S3-N16R8',
          title: 'ESP32-S3-N16R8 Dev Board + INMP441 I2S Mic + MAX98357A Amp',
          description: 'Compact budget voice kit parts (~$22 USD total) ready for a custom enclosure.',
          siteName: 'Amazon Mexico',
        },
      ],
    },
    ago: 37 * MIN,
  },
  {
    role: 'user',
    text: 'the second one',
    meta: { replyTo: { id: 'hardware-builds', role: 'assistant', text: 'love that, especially with luisa designing the shell. two solid builds:' } },
    ago: 36 * MIN,
  },
  {
    role: 'user',
    text: 'send me the respeaker docs too',
    ago: 35 * MIN,
  },
  {
    id: 'respeaker-docs',
    role: 'assistant',
    text: 'here is the wiring and ESPHome setup guide for it:',
    meta: {
      links: [
        {
          id: 'seed-link-respeaker-wiki',
          url: 'https://wiki.seeedstudio.com/respeaker_lite/',
          title: 'Getting Started with ReSpeaker Lite',
          description: 'Pinout, I2S audio setup, enclosure tips, and ESPHome voice assistant firmware guide.',
          siteName: 'Seeed Studio Wiki',
          imageUrl: RESPEAKER_OG_SVG,
        },
      ],
    },
    ago: 34 * MIN,
  },
  {
    role: 'user',
    text: 'yes i need the actual posting pages and prices',
    ago: 32 * MIN,
  },
  {
    // Several images and several links in one message: an album and a shared link card.
    id: 'respeaker-prices',
    role: 'assistant',
    text: 'best deal is the seeed store on aliexpress: kit + 5W speaker, MX$695.95 with free shipping. want me to grab it?',
    meta: {
      images: [
        { id: 'seed-shop-1', title: 'AliExpress cart', url: shopScreenshot('AliExpress', 'ReSpeaker Lite kit', 'MX$695.95', '#d9001b') },
        { id: 'seed-shop-2', title: 'Seeed Studio checkout', url: shopScreenshot('Seeed Studio', 'ReSpeaker Lite kit', 'US$55.56', '#0f766e') },
      ],
      links: [
        {
          id: 'seed-price-aliexpress',
          url: 'https://www.aliexpress.com/item/1005000000000000.html',
          title: 'AliExpress (Seeed store)',
          siteName: 'aliexpress.com',
        },
        {
          id: 'seed-price-seeed',
          url: 'https://www.seeedstudio.com/ReSpeaker-Lite-Voice-Assistant-Kit.html',
          title: 'ReSpeaker Lite Voice Assistant Kit, Full Kit of 2 Mic Array, pre-soldered XIAO ESP32S3',
          siteName: 'seeedstudio.com',
          imageUrl: RESPEAKER_OG_SVG,
        },
        {
          id: 'seed-price-board',
          url: 'https://www.seeedstudio.com/ReSpeaker-Lite-p-5928.html',
          title: 'reSpeaker Lite 2-Mic Array Voice Kit',
          siteName: 'seeedstudio.com',
        },
      ],
    },
    ago: 30 * MIN,
  },
  {
    // Three images sent by the person: a row of squares on their side.
    role: 'user',
    text: 'what about these?',
    meta: {
      replyTo: { id: 'respeaker-prices', role: 'assistant', text: 'best deal is the seeed store on aliexpress: kit + 5W speaker, MX$695.95 with free shipping. want me to grab it?' },
      images: [
        { id: 'seed-sent-1', title: 'DigiKey', url: shopScreenshot('DigiKey', 'ReSpeaker Lite', 'US$29.90', '#b91c1c') },
        { id: 'seed-sent-2', title: 'Mouser', url: shopScreenshot('Mouser', 'ReSpeaker Lite', 'US$31.20', '#1d4ed8') },
        { id: 'seed-sent-3', title: 'Amazon', url: shopScreenshot('Amazon', 'ReSpeaker Lite', 'MX$1,240', '#232f3e') },
      ],
    },
    ago: 29 * MIN,
  },
  {
    role: 'user',
    text: 'show me all the shops you checked',
    ago: 28 * MIN,
  },
  {
    id: 'respeaker-shops',
    role: 'assistant',
    text: 'these are all six, aliexpress still wins.',
    meta: {
      images: [
        { id: 'seed-all-1', title: 'AliExpress', url: shopScreenshot('AliExpress', 'ReSpeaker Lite kit', 'MX$695.95', '#d9001b') },
        { id: 'seed-all-2', title: 'Seeed Studio', url: shopScreenshot('Seeed Studio', 'ReSpeaker Lite kit', 'US$55.56', '#0f766e') },
        { id: 'seed-all-3', title: 'DigiKey', url: shopScreenshot('DigiKey', 'ReSpeaker Lite', 'US$29.90', '#b91c1c') },
        { id: 'seed-all-4', title: 'Mouser', url: shopScreenshot('Mouser', 'ReSpeaker Lite', 'US$31.20', '#1d4ed8') },
        { id: 'seed-all-5', title: 'Amazon', url: shopScreenshot('Amazon', 'ReSpeaker Lite', 'MX$1,240', '#232f3e') },
        { id: 'seed-all-6', title: 'Mercado Libre', url: shopScreenshot('Mercado Libre', 'ReSpeaker Lite', 'MX$1,399', '#ca8a04') },
      ],
    },
    ago: 27 * MIN,
  },
  {
    role: 'user',
    text: 'also pull my open blockers from linear',
    ago: 20 * MIN,
  },
  {
    role: 'assistant',
    text: '',
    meta: { mcpRequest: LINEAR_MCP_REQUEST },
    ago: 19 * MIN + 50_000,
  },
  {
    role: 'assistant',
    text: 'two blockers in the current cycle: ENG-412 (oauth token rotation) and ENG-419 (desktop updater signing).',
    ago: 19 * MIN,
  },
  {
    // A document whose name is far wider than a phone.
    role: 'assistant',
    text: '',
    meta: {
      files: [
        {
          id: 'seed-long-name',
          title: 'Water payment receipt details: 5/2026, $134.00 MXN, SEGIAGUA CDMX paid through the BBVA portal.txt',
          mimeType: 'text/plain',
          sizeBytes: 1_240,
          taskId: '__SEED_TASK_0__',
          artifactId: '__SEED_TASK_0__-art-pdf',
        },
        {
          id: 'seed-docx',
          title: 'Water service contract.docx',
          mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          sizeBytes: 38_400,
          taskId: '__SEED_TASK_0__',
          artifactId: '__SEED_TASK_0__-art-pdf',
        },
        {
          id: 'seed-zip',
          title: 'Bill photos.zip',
          mimeType: 'application/zip',
          sizeBytes: 948_320,
          taskId: '__SEED_TASK_0__',
          artifactId: '__SEED_TASK_0__-art-pdf',
        },
      ],
    },
    ago: 5 * MIN - 5_000,
  },
  {
    // A photo sent from the iPhone with no text.
    role: 'user',
    text: '[attachment]',
    meta: { images: [{ id: 'seed-water-bill', title: 'Water bill', url: WATER_BILL_SVG }] },
    ago: 6 * MIN,
  },
  {
    role: 'user',
    text: 'grab f5, f6, f7 for the 9:45 pm dune show at cinemex manacar',
    ago: 4 * MIN,
  },
  // Small talk: Eevee sends separate messages when a reply naturally splits in two.
  { role: 'user', text: 'we finally shipped the redesign today!!', ago: 75_000 },
  {
    role: 'assistant',
    text: 'huge, congrats',
    ago: 70_000,
  },
  {
    role: 'assistant',
    text: "how's it holding up out there so far",
    ago: 69_000,
  },
  { role: 'user', text: 'good! should i name the next app Nimbus or Fernway?', ago: 50_000 },
  {
    role: 'assistant',
    text: 'fernway',
    ago: 45_000,
  },
  {
    role: 'assistant',
    text: 'nimbus sounds like every cloud tool from 2015, fernway actually sticks in your head',
    ago: 44_000,
  },
  // A multi-paragraph message with a list stays in one bubble (never forcefully split).
  { role: 'user', text: 'nice. which parts do i order for the speaker?', ago: 30_000 },
  {
    role: 'assistant',
    text: "four things and you're set:\n\n- board: ESP32-S3 DevKitC-1\n- mics: 2x INMP441\n- amp: MAX98357A\n- speaker: 4 ohm, 40mm\n\naround $700 MXN all in, so there's plenty left for luisa's shell",
    ago: 25_000,
  },
  // Inline link inside an Eevee message: favicon + lighter text, no blue underline.
  {
    role: 'assistant',
    source: 'proactive',
    text: "dotenvx says it'll permanently delete the handlemotion Armor team and its 3 private keys on january 7, unless you subscribe. want me to help you [save the keys](https://dotenvx.com/pricing) or check the [export docs](https://github.com/dotenvx/dotenvx)?",
    ago: 15_000,
  },
  // Google Maps location attachment: single place and grouped nearby options.
  {
    role: 'user',
    text: 'fam asked me to get butter not margerina wtf is that and where near me on new year’s eve',
    ago: 12_000,
  },
  {
    id: 'butter-location',
    role: 'assistant',
    text: "butter is \"mantequilla,\" made from cream. margarine is usually made from vegetable oils, so look for mantequilla in the refrigerated dairy section\n\nChedraui Selecto Plaza México normally closes at 11 pm, though New Year's Eve hours may differ",
    meta: {
      links: [
        {
          id: 'seed-map-chedraui',
          url: 'https://www.google.com/maps/search/?api=1&query=Chedraui+Selecto+Plaza+M%C3%A9xico+Av.+M%C3%A9xico+3300+Monraz',
          title: 'Chedraui Selecto Plaza México',
          description: 'Av. México 3300, Monraz',
          siteName: 'Google Maps',
        },
      ],
    },
    ago: 10_000,
  },
  {
    role: 'user',
    text: "let's try seven eleven or smth",
    ago: 7_000,
  },
  {
    id: 'nearby-convenience',
    role: 'assistant',
    text: 'two 24-hour spots closest to you, the 7-Eleven on Av. México is usually better stocked for dairy',
    meta: {
      links: [
        {
          id: 'seed-map-7eleven',
          url: 'https://www.google.com/maps/search/?api=1&query=7-Eleven+Av.+M%C3%A9xico+Monraz+Guadalajara',
          title: '7-Eleven Av. México',
          description: 'Av. México 2960, Terranova',
          siteName: 'Google Maps',
        },
        {
          id: 'seed-map-oxxo',
          url: 'https://www.google.com/maps/search/?api=1&query=OXXO+Monraz+Av.+Manuel+Acu%C3%B1a+Guadalajara',
          title: 'OXXO Monraz',
          description: 'Av. Manuel Acuña 3120, Monraz',
          siteName: 'Google Maps',
        },
      ],
    },
    ago: 5_000,
  },
];

type SeedInputRequest = {
  id: string;
  title: string;
  description: string;
  fields: InputField[];
  link?: { label: string; url: string };
  payment?: PaymentApprovalMeta;
  status: 'pending' | 'provided';
  providedNames?: string[];
  savedVaultName?: string;
  ago: number;
};

const INPUT_REQUESTS: SeedInputRequest[] = [
  {
    id: 'dev-payment-united-paid',
    title: 'United Airlines',
    description: 'SFO 8:05 AM → 4:41 PM EWR',
    fields: [],
    payment: {
      merchant: 'United Airlines',
      merchantUrl: 'https://united.com',
      amount: '$321.00',
      description: 'SFO 8:05 AM → 4:41 PM EWR',
      metaLabel: 'Thu Nov 12',
      metaSublabel: 'Nonstop',
      items: [
        { label: 'Passenger', value: 'Rodrigo' },
        { label: '1 × Economy', value: '$289.00' },
        { label: 'Taxes and fees', value: '$32.00' },
      ],
      ctaVerb: 'Book',
      cardName: 'amex_gold',
      approvedCardName: 'amex_gold',
      approvedCardTitle: 'Amex Gold',
      approvedCardLast4: '4242',
      paymentStatus: 'paid',
      receiptNumber: 'UA-849201',
    },
    status: 'provided',
    providedNames: ['amex_gold_number', 'payment_card_number'],
    ago: 2 * HOUR - 6 * MIN,
  },
  {
    // No line items and no confirmation. The icon service has this logo only without the "www.".
    id: 'dev-payment-water',
    title: 'SEGIAGUA CDMX (BBVA portal)',
    description: 'Water bill 5/2026',
    fields: [],
    payment: {
      merchant: 'SEGIAGUA CDMX (BBVA portal)',
      merchantUrl: 'https://www.segiagua.cdmx.gob.mx',
      amount: '$134.00 MXN',
      description: 'Water bill 5/2026',
      approvedCardName: 'nu_visa',
      approvedCardTitle: 'Nu Visa',
      approvedCardLast4: '8819',
      paymentStatus: 'approved',
      unconfirmed: true,
    },
    status: 'provided',
    providedNames: ['nu_visa_number'],
    ago: 5 * MIN,
  },
  {
    id: 'dev-payment-cinemex',
    title: 'Cinemex Manacar',
    description: 'Sala 3 · 9:45 PM',
    fields: [],
    payment: {
      merchant: 'Cinemex Manacar',
      merchantUrl: 'https://cinemex.com',
      amount: '$363 MXN',
      description: 'Sala 3 · 9:45 PM',
      metaLabel: 'Tonight',
      metaSublabel: 'Premium',
      items: [
        { label: 'Movie', value: 'Dune: Part Two (Sub)' },
        { label: '3 × Adult ticket', value: '$363.00' },
        { label: 'Seats', value: 'F5, F6, F7' },
      ],
      ctaVerb: 'Pay',
      cardName: 'amex_gold',
      paymentStatus: 'pending',
      allowedHosts: ['cinemex.com'],
      availableCards: [
        { id: 'dev-card-amex', name: 'amex_gold', title: 'Amex Gold', last4: '4242' },
        { id: 'dev-card-visa', name: 'nu_visa', title: 'Nu Visa', last4: '8819' },
      ],
    },
    status: 'pending',
    ago: 2 * MIN + 50_000,
  },
];

type SeedArtifact = {
  /** The machine's last frame, which the task's screen freezes on. */
  screen?: boolean;
  kind: 'doc' | 'table' | 'image' | 'file';
  title: string;
  summary: string;
  mimeType?: string;
  content: string;
};

type SeedTask = {
  title: string;
  description: string;
  status: 'running' | 'completed' | 'failed';
  target?: 'boat' | 'computer';
  result?: string;
  error?: string;
  steps?: Array<{ content: string; status: 'pending' | 'in_progress' | 'completed' }>;
  artifacts?: SeedArtifact[];
  ago: number;
  durationMs?: number;
};

const TASKS: SeedTask[] = [
  {
    title: 'Comparing SFO → EWR flights',
    description: 'Find nonstop flights SFO → EWR for Thu Nov 12 and book the 8:05 AM United flight.',
    status: 'completed',
    steps: [
      { content: 'Compare nonstop SFO → EWR fares on Thu Nov 12', status: 'completed' },
      { content: 'Book United 8:05 AM nonstop ($321.00)', status: 'completed' },
      { content: 'Download boarding pass PDF', status: 'completed' },
    ],
    artifacts: [
      {
        kind: 'image',
        screen: true,
        title: 'final-screen.svg',
        summary: 'Final screen capture',
        mimeType: 'image/svg+xml',
        content: FLIGHT_FINAL_SCREEN_SVG,
      },
      {
        kind: 'image',
        title: 'sfo-ewr-flights.png',
        summary: 'Nonstop fares for Thu Nov 12',
        mimeType: 'image/svg+xml',
        content: FLIGHT_SCREENSHOT_SVG,
      },
      {
        kind: 'table',
        title: 'flight-options.csv',
        summary: 'Top 3 nonstop fares',
        mimeType: 'text/csv',
        content:
          '| Airline | Depart | Arrive | Price |\n| --- | --- | --- | --- |\n| United | 8:05 AM | 4:41 PM | $321 |\n| Alaska | 10:30 AM | 7:08 PM | $368 |\n| United | 1:15 PM | 9:52 PM | $394 |',
      },
      {
        kind: 'doc',
        title: 'Newark trip.md',
        summary: 'The whole trip in one place',
        mimeType: 'text/markdown',
        content:
          '# Newark Trip, Nov 12–14\n\n**Flight:** United, SFO 8:05 AM to EWR 4:41 PM, nonstop\n**Hotel:** 100 Example Street, Newark. Check-in after 3:00 PM with a keypad.\n- Room **214**, confirmation **EX-5521**\n- Late checkout until 1:00 PM\n\n## Getting there\n\n1. AirTrain to Newark Penn Station\n2. Ten minutes on foot\n',
      },
    ],
    result: 'Booked United 8:05 AM nonstop SFO → EWR for $321.00. Confirmation #UA-849201.',
    ago: 2 * HOUR - 50_000,
    durationMs: 2 * MIN + 10_000,
  },
  {
    title: 'Booking Cinemex Manacar tickets',
    description: 'Grab seats F5, F6, F7 for the 9:45 PM Dune: Part Two show at Cinemex Manacar.',
    status: 'running',
    steps: [
      { content: 'Select 9:45 PM Sala 3 showtime at Cinemex Manacar', status: 'completed' },
      { content: 'Hold seats F5, F6, F7 and verify $363 MXN total', status: 'completed' },
      { content: 'Waiting for payment approval to finish checkout', status: 'in_progress' },
    ],
    ago: 3 * MIN + 50_000,
  },
  {
    title: 'Hiding macOS accessibility indicators',
    description:
      'The user wants to hide the macOS menu bar accessibility indicator. Find the Terminal `defaults write` commands, run them, and say whether a restart is needed.',
    status: 'completed',
    target: 'computer',
    steps: [
      { content: 'Find the right defaults commands', status: 'completed' },
      { content: 'Run them on this Mac', status: 'completed' },
    ],
    result: 'Ran both commands on your Mac. Restart to apply them.',
    ago: 2 * MIN,
    durationMs: 49_000,
  },
];

type SeedComputer = {
  id: string;
  name: string;
  platform: string;
  capabilities: string[];
  settingsJson?: string;
  ago: number;
};

const COMPUTERS: SeedComputer[] = [
  {
    id: 'dev-computer-mac',
    name: 'MacBook Pro',
    platform: 'darwin-arm64',
    capabilities: ['voice', 'cua', 'computer-tasks'],
    ago: 15_000,
  },
  {
    id: 'dev-computer-iphone',
    name: 'iPhone',
    platform: 'ios-pwa',
    capabilities: ['voice', 'mobile'],
    ago: 4 * MIN,
  },
  {
    id: 'dev-computer-cloud',
    name: "Eevee's Machine",
    platform: 'linux-vps',
    capabilities: ['cloud-worker', 'eevee', 'cua', 'computer-tasks'],
    ago: 2 * HOUR,
  },
  {
    id: 'dev-computer-tv',
    name: 'Living Room TV',
    platform: 'webos',
    capabilities: ['tv', 'apps', 'wol', 'media'],
    settingsJson: JSON.stringify({ tvIp: '192.168.1.245', tvPaired: true }),
    ago: 30 * MIN,
  },
];

/** Inserts seed rows for `userId` unless they already have chat history or tasks. */
export async function seedDevData(db: D1Database, userId: string): Promise<void> {
  const existing = await db
    .prepare('select (select count(*) from chat_messages where user_id = ?1) + (select count(*) from tasks where user_id = ?1) as n')
    .bind(userId)
    .first<{ n: number }>();
  if ((existing?.n ?? 0) > 0) return;

  await ensureD1Columns(db, 'input_requests', [['payment_json', 'text']]);
  await ensureD1Columns(db, 'task_artifacts', [
    ['size_bytes', 'integer'],
    ['r2_key', 'text'],
  ]);

  const now = Date.now();
  const seedTask0Id = `${userId.slice(0, 12)}-dev-task-0`;
  const statements = [
    ...MESSAGES.map((m, i) => {
      const createdAt = now - m.ago;
      const prefix = `${userId.slice(0, 12)}-dev-`;
      const msgId = m.id ? `${prefix}${m.id}` : `${prefix}msg-${i}`;
      let meta = m.meta;
      if (meta?.mcpRequest) {
        meta = {
          ...meta,
          mcpRequest: {
            ...(meta.mcpRequest as Omit<McpConnectRequestView, 'createdAt'>),
            createdAt,
          },
        };
      }
      if (meta?.replyTo && typeof meta.replyTo === 'object') {
        const reply = meta.replyTo as { id: string; role: string; text: string };
        meta = { ...meta, replyTo: { ...reply, id: `${prefix}${reply.id}` } };
      }
      if (Array.isArray(meta?.files)) {
        meta = {
          ...meta,
          files: (meta.files as Array<Record<string, unknown>>).map((f) => ({
            ...f,
            taskId: f.taskId === '__SEED_TASK_0__' ? seedTask0Id : f.taskId,
            artifactId: String(f.artifactId).replace('__SEED_TASK_0__', seedTask0Id),
          })),
        };
      }
      return db
        .prepare('insert or ignore into chat_messages (id, user_id, role, text, source, meta_json, created_at) values (?, ?, ?, ?, ?, ?, ?)')
        .bind(msgId, userId, m.role, m.text, m.source ?? 'text', meta ? JSON.stringify(meta) : null, createdAt);
    }),
    ...INPUT_REQUESTS.map((r) => {
      const createdAt = now - r.ago;
      const decidedAt = r.status === 'provided' ? createdAt + 45_000 : null;
      return db
        .prepare(
          `insert or ignore into input_requests
            (id, user_id, task_id, session_id, title, description, fields_json, link_json, payment_json, status, provided_names_json, saved_vault_name, expires_at, created_at, decided_at)
           values (?, ?, null, 'web-chat', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          `${userId.slice(0, 12)}-${r.id}`,
          userId,
          r.title,
          r.description,
          JSON.stringify(r.fields),
          r.link ? JSON.stringify(r.link) : null,
          r.payment ? JSON.stringify(r.payment) : null,
          r.status,
          JSON.stringify(r.providedNames ?? []),
          r.savedVaultName ?? null,
          now + 24 * HOUR,
          createdAt,
          decidedAt,
        );
    }),
    db
      .prepare(
        `insert or ignore into mcp_connections
          (id, user_id, name, url, transport, auth_mode, enabled, state, tools_json, disabled_tools_json, last_connected_at, created_at, updated_at)
         values (?, ?, 'Linear', 'https://mcp.linear.app/mcp', 'http', 'auto', 1, 'connected', ?, '[]', ?, ?, ?)`,
      )
      .bind(
        'dev-mcp-linear',
        userId,
        JSON.stringify([
          { name: 'list_issues', description: 'List Linear issues' },
          { name: 'create_issue', description: 'Create a Linear issue' },
          { name: 'list_cycles', description: 'List active cycles' },
        ]),
        now - 19 * MIN,
        now - 20 * MIN,
        now - 19 * MIN,
      ),
    ...TASKS.flatMap((t, i) => {
      const createdAt = now - t.ago;
      const finishedAt = t.status === 'running' ? null : createdAt + (t.durationMs ?? 0);
      const taskId = `${userId.slice(0, 12)}-dev-task-${i}`;
      const taskStmt = db
        .prepare(
          'insert or ignore into tasks (id, user_id, title, description, status, target, runner, result, error, steps_json, duration_ms, created_at, started_at, finished_at, updated_at) ' +
            "values (?, ?, ?, ?, ?, ?, 'eevee', ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(
          taskId,
          userId,
          t.title,
          t.description,
          t.status,
          t.target ?? 'boat',
          t.result ?? '',
          t.error ?? null,
          t.steps ? JSON.stringify(t.steps) : null,
          t.durationMs ?? null,
          createdAt,
          createdAt,
          finishedAt,
          finishedAt ?? createdAt,
        );
      const artifactStmts = (t.artifacts ?? []).map((art, j) =>
        db
          .prepare(
            'insert or ignore into task_artifacts (id, task_id, user_id, call_key, kind, title, summary, mime_type, content, created_at) ' +
              'values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          )
          .bind(
            `${taskId}-art-${j}`,
            taskId,
            userId,
            art.screen ? FINAL_SCREEN_KEY : `seed-${j}`,
            art.kind,
            art.title,
            art.summary,
            art.mimeType ?? null,
            art.content,
            createdAt + (j + 1) * 1000,
          ),
      );
      return [taskStmt, ...artifactStmts];
    }),
    db
      .prepare(
        'insert or ignore into task_artifacts (id, task_id, user_id, call_key, kind, title, summary, mime_type, size_bytes, content, created_at) ' +
          'values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .bind(
        `${seedTask0Id}-art-pdf`,
        seedTask0Id,
        userId,
        'seed-pdf',
        'file',
        'United Boarding Pass.pdf',
        'PDF document',
        'application/pdf',
        248_320,
        SEED_TICKET_PDF_DATA_URL,
        now - (2 * HOUR - 8 * MIN),
      ),
    ...COMPUTERS.map((c) => {
      const seenAt = now - c.ago;
      return db
        .prepare(
          'insert or ignore into computers (id, user_id, name, platform, capabilities, settings_json, last_seen_at, created_at) values (?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(
          c.id,
          userId,
          c.name,
          c.platform,
          JSON.stringify(c.capabilities),
          c.settingsJson ?? '{}',
          seenAt,
          seenAt,
        );
    }),
  ];
  await db.batch(statements);

  // Seed an active Eevee SaaS subscription, idempotent 10,000-credit grant, sample usage, and managed Fly Machine.
  const periodStart = now - 10 * 24 * HOUR;
  const periodEnd = now + 20 * 24 * HOUR;
  const subId = `sub_dev_${userId.slice(0, 12)}`;
  const custId = `cus_dev_${userId.slice(0, 12)}`;
  try {
    await db.batch([
      db
        .prepare(
          `insert or ignore into billing_subscriptions (
             user_id, stripe_customer_id, stripe_subscription_id, stripe_price_id,
             plan_id, status, current_period_start, current_period_end,
             cancel_at_period_end, created_at, updated_at
           ) values (?, ?, ?, 'price_dev_eevee_29', 'eevee_monthly', 'active', ?, ?, 0, ?, ?)`,
        )
        .bind(userId, custId, subId, periodStart, periodEnd, periodStart, now),
      db
        .prepare(
          `insert or ignore into billing_grants (
             id, user_id, idempotency_key, source, credits_granted, period_start, period_end, created_at
           ) values (?, ?, ?, 'dev_seed', 10000, ?, ?, ?)`,
        )
        .bind(`grant-dev-${userId}`, userId, `grant:${subId}:${periodStart}`, periodStart, periodEnd, periodStart),
      db
        .prepare(
          `insert or ignore into usage_events (
             id, user_id, idempotency_key, kind, credits, raw_quantity, model,
             period_start, period_end, stripe_status, created_at
           ) values (?, ?, ?, 'chat', 640, 185000, 'gemini-helium', ?, ?, 'reported', ?)`,
        )
        .bind(`usage-dev-chat-${userId}`, userId, `dev:seed:chat:${userId}`, periodStart, periodEnd, now - 4 * HOUR),
      db
        .prepare(
          `insert or ignore into usage_events (
             id, user_id, idempotency_key, kind, credits, raw_quantity, model,
             period_start, period_end, stripe_status, created_at
           ) values (?, ?, ?, 'voice', 720, 2160, 'gemini-live-duplex-1', ?, ?, 'reported', ?)`,
        )
        .bind(`usage-dev-voice-${userId}`, userId, `dev:seed:voice:${userId}`, periodStart, periodEnd, now - 2 * HOUR),
      db
        .prepare(
          `insert or ignore into usage_events (
             id, user_id, idempotency_key, kind, credits, raw_quantity, model,
             period_start, period_end, stripe_status, created_at
           ) values (?, ?, ?, 'fly_task', 60, 1800000, 'fly-shared-cpu-2x', ?, ?, 'reported', ?)`,
        )
        .bind(`usage-dev-fly-${userId}`, userId, `dev:seed:fly:${userId}`, periodStart, periodEnd, now - HOUR),
      db
        .prepare(
          `insert or ignore into user_machines (
             user_id, provider, app_name, machine_id, volume_id, region, image,
             status, last_woken_at, created_at, updated_at
           ) values (?, 'fly', 'eevee-worker', ?, ?, 'iad', 'registry.fly.io/eevee-worker:latest', 'ready', ?, ?, ?)`,
        )
        .bind(userId, `mach_dev_${userId.slice(0, 8)}`, `vol_dev_${userId.slice(0, 8)}`, now - 40 * MIN, periodStart, now),
    ]);
  } catch {
    // Ignore if billing migration has not been applied in a minimal test database.
  }
}
