import * as THREE from 'three';
import type { DemoSceneState, OwnerDomState, RenterDomState } from '../types';

export const SCREEN_PX_W = 720;
export const SCREEN_PX_H = 1556;

const INK = '#F2EEE6';
const INK_SOFT = 'rgba(242, 238, 230, 0.68)';
const INK_FAINT = 'rgba(242, 238, 230, 0.42)';
const EMERALD = '#34C38F';
const AMBER = '#E8A54B';
const RED = '#E5484D';
const SANS = '"Geist", system-ui, -apple-system, sans-serif';

export interface ScreenDrawInput {
  role: 'renter' | 'owner';
  sceneState: DemoSceneState;
  renterDomState: RenterDomState;
  ownerDomState: OwnerDomState;
  statusText: string;
  paymentText: string;
  isPreview: boolean;
  timeSec: number;
  elapsedSec: number;
  stateSec: number;
}

export interface ScreenCanvasHandle {
  texture: THREE.CanvasTexture;
  draw(input: ScreenDrawInput): void;
  dispose(): void;
}

function rr(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function circle(ctx: CanvasRenderingContext2D, x: number, y: number, r: number): void {
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
}

function clockTime(): string {
  const now = new Date();
  return `${now.getHours()}:${String(now.getMinutes()).padStart(2, '0')}`;
}

function formatElapsed(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

function wallpaper(ctx: CanvasRenderingContext2D, tint: string, strength: number): void {
  const W = SCREEN_PX_W;
  const H = SCREEN_PX_H;
  const base = ctx.createLinearGradient(0, 0, 0, H);
  base.addColorStop(0, '#0f1211');
  base.addColorStop(0.55, '#090b0a');
  base.addColorStop(1, '#050606');
  ctx.fillStyle = base;
  ctx.fillRect(0, 0, W, H);
  const bloom = ctx.createRadialGradient(W * 0.5, H * 0.92, 40, W * 0.5, H * 0.92, H * 0.72);
  bloom.addColorStop(0, tint);
  bloom.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.globalAlpha = strength;
  ctx.fillStyle = bloom;
  ctx.fillRect(0, 0, W, H);
  ctx.globalAlpha = 1;
}

function statusBar(ctx: CanvasRenderingContext2D, time: string): void {
  const W = SCREEN_PX_W;
  ctx.fillStyle = INK;
  ctx.font = `600 34px ${SANS}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(time, 118, 76);

  for (let i = 0; i < 4; i++) {
    const h = 10 + i * 6;
    rr(ctx, W - 214 + i * 12, 88 - h, 8, h, 2);
    ctx.fill();
  }
  ctx.font = `600 26px ${SANS}`;
  ctx.fillText('5G', W - 136, 77);
  rr(ctx, W - 106, 62, 52, 28, 8);
  ctx.strokeStyle = INK_SOFT;
  ctx.lineWidth = 2.5;
  ctx.stroke();
  rr(ctx, W - 102, 66, 40, 20, 5);
  ctx.fill();
  rr(ctx, W - 51, 71, 4, 10, 2);
  ctx.fill();

  rr(ctx, W / 2 - 118, 38, 236, 70, 35);
  ctx.fillStyle = '#000';
  ctx.fill();
}

function homeIndicator(ctx: CanvasRenderingContext2D): void {
  rr(ctx, SCREEN_PX_W / 2 - 120, SCREEN_PX_H - 34, 240, 10, 5);
  ctx.fillStyle = 'rgba(242,238,230,0.65)';
  ctx.fill();
}

function appIcon(ctx: CanvasRenderingContext2D, x: number, y: number, size: number): void {
  rr(ctx, x, y, size, size, size * 0.24);
  const g = ctx.createLinearGradient(x, y, x, y + size);
  g.addColorStop(0, '#3fd19c');
  g.addColorStop(1, '#1f8f66');
  ctx.fillStyle = g;
  ctx.fill();
  ctx.fillStyle = '#05140e';
  ctx.font = `700 ${Math.round(size * 0.5)}px ${SANS}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('R', x + size / 2, y + size / 2 + 2);
}

function wrap(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, maxW: number, lineH: number, maxLines: number): void {
  const words = text.split(' ');
  let line = '';
  let lines = 0;
  for (const word of words) {
    const test = line ? `${line} ${word}` : word;
    if (ctx.measureText(test).width > maxW && line) {
      ctx.fillText(line, x, y + lines * lineH);
      lines += 1;
      line = word;
      if (lines >= maxLines) return;
    } else {
      line = test;
    }
  }
  if (line && lines < maxLines) ctx.fillText(line, x, y + lines * lineH);
}

function waveform(ctx: CanvasRenderingContext2D, cy: number, t: number, level: number, color: string): void {
  const bars = 38;
  const barW = 9;
  const gap = 6;
  const total = bars * barW + (bars - 1) * gap;
  const x0 = (SCREEN_PX_W - total) / 2;
  for (let i = 0; i < bars; i++) {
    const u = i / (bars - 1);
    const env = Math.sin(Math.PI * u);
    const n = Math.abs(Math.sin(t * 6.1 + i * 0.7) * 0.6 + Math.sin(t * 3.3 + i * 1.9) * 0.4);
    const h = 8 + level * env * (24 + n * 124);
    rr(ctx, x0 + i * (barW + gap), cy - h / 2, barW, h, barW / 2);
    ctx.fillStyle = color;
    ctx.globalAlpha = 0.35 + 0.65 * env;
    ctx.fill();
  }
  ctx.globalAlpha = 1;
}

function handsetGlyph(ctx: CanvasRenderingContext2D, x: number, y: number, rotation: number, color = INK): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(rotation);
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.ellipse(-26, 0, 12, 17, 0, 0, Math.PI * 2);
  ctx.ellipse(26, 0, 12, 17, 0, 0, Math.PI * 2);
  ctx.fill();
  rr(ctx, -30, -12, 60, 16, 8);
  ctx.fill();
  ctx.restore();
}

function standbyScreen(ctx: CanvasRenderingContext2D, input: ScreenDrawInput): void {
  const W = SCREEN_PX_W;
  const isRenter = input.role === 'renter';
  wallpaper(ctx, 'rgba(52, 195, 143, 0.28)', 0.48);
  statusBar(ctx, clockTime());

  const pillW = 240;
  rr(ctx, W / 2 - pillW / 2, 196, pillW, 54, 27);
  ctx.fillStyle = 'rgba(242, 238, 230, 0.06)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(52, 195, 143, 0.42)';
  ctx.lineWidth = 2;
  ctx.stroke();
  circle(ctx, W / 2 - 78, 223, 7);
  ctx.fillStyle = EMERALD;
  ctx.fill();
  ctx.fillStyle = INK;
  ctx.font = `600 26px ${SANS}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(isRenter ? 'Renter line' : 'Owner line', W / 2 + 12, 224);

  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = INK;
  ctx.font = `600 74px ${SANS}`;
  ctx.fillText('RentUrRide AI', W / 2, 356);

  ctx.fillStyle = INK_SOFT;
  ctx.font = `500 32px ${SANS}`;
  const liveNote =
    input.statusText && !input.statusText.toLowerCase().includes('not set up')
      ? input.statusText
      : isRenter
        ? 'Ready for your call'
        : 'Waiting for owner check';
  ctx.fillText(liveNote.length > 34 ? `${liveNote.slice(0, 32)}...` : liveNote, W / 2, 414);

  const cy = 668;
  const breath = Math.sin(input.timeSec * 1.8) * 8;
  for (let i = 0; i < 3; i++) {
    circle(ctx, W / 2, cy, 108 + i * 44 + breath * (i + 1) * 0.22);
    ctx.strokeStyle = EMERALD;
    ctx.globalAlpha = 0.22 - i * 0.06;
    ctx.lineWidth = 2.5;
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
  circle(ctx, W / 2, cy, 96);
  ctx.fillStyle = '#141917';
  ctx.fill();
  ctx.strokeStyle = 'rgba(52, 195, 143, 0.5)';
  ctx.lineWidth = 3;
  ctx.stroke();
  ctx.fillStyle = EMERALD;
  ctx.font = `600 56px ${SANS}`;
  ctx.textBaseline = 'middle';
  ctx.fillText(isRenter ? 'AI' : 'GH', W / 2, cy + 3);
  ctx.textBaseline = 'alphabetic';

  waveform(ctx, 940, input.timeSec * 0.45, 0.14, EMERALD);

  const cardX = 48;
  const cardW = W - 96;
  rr(ctx, cardX, 1110, cardW, 200, 34);
  ctx.fillStyle = 'rgba(242, 238, 230, 0.05)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(242, 238, 230, 0.11)';
  ctx.lineWidth = 2;
  ctx.stroke();

  ctx.textAlign = 'left';
  ctx.fillStyle = EMERALD;
  ctx.font = `600 24px ${SANS}`;
  ctx.fillText(isRenter ? 'Accra demo fleet' : 'Automated verification', cardX + 34, 1166);
  ctx.fillStyle = INK;
  ctx.font = `500 30px ${SANS}`;
  wrap(
    ctx,
    isRenter ? 'East Legon, Airport Residential, Osu and Tema.' : 'Rings when the assistant holds a car for a renter.',
    cardX + 34,
    1214,
    cardW - 68,
    38,
    2,
  );

  homeIndicator(ctx);
}

function callButton(ctx: CanvasRenderingContext2D, x: number, y: number, label: string, glyph: (cx: number, cy: number) => void): void {
  circle(ctx, x, y, 74);
  ctx.fillStyle = 'rgba(242, 238, 230, 0.14)';
  ctx.fill();
  ctx.strokeStyle = INK;
  ctx.fillStyle = INK;
  ctx.lineWidth = 5;
  ctx.lineCap = 'round';
  glyph(x, y);
  ctx.fillStyle = INK;
  ctx.font = `500 26px ${SANS}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  ctx.fillText(label, x, y + 118);
}

function inCall(
  ctx: CanvasRenderingContext2D,
  input: ScreenDrawInput,
  status: string,
  statusColor: string,
  level: number,
  waveColor: string,
): void {
  const W = SCREEN_PX_W;
  wallpaper(ctx, waveColor === AMBER ? 'rgba(232, 165, 75, 0.42)' : 'rgba(52, 195, 143, 0.42)', 0.52);
  statusBar(ctx, clockTime());

  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = statusColor;
  ctx.font = `500 34px ${SANS}`;
  ctx.fillText(status, W / 2, 262);
  ctx.fillStyle = INK;
  ctx.font = `600 76px ${SANS}`;
  ctx.fillText('RentUrRide AI', W / 2, 352);

  waveform(ctx, 620, input.timeSec, level, waveColor);

  const row1 = 1000;
  callButton(ctx, 170, row1, 'audio', (cx, cy) => {
    ctx.beginPath();
    ctx.moveTo(cx - 24, cy - 10);
    ctx.lineTo(cx - 12, cy - 10);
    ctx.lineTo(cx + 4, cy - 24);
    ctx.lineTo(cx + 4, cy + 24);
    ctx.lineTo(cx - 12, cy + 10);
    ctx.lineTo(cx - 24, cy + 10);
    ctx.closePath();
    ctx.fill();
    ctx.beginPath();
    ctx.arc(cx + 8, cy, 18, -0.9, 0.9);
    ctx.stroke();
  });
  callButton(ctx, W / 2, row1, 'mute', (cx, cy) => {
    rr(ctx, cx - 11, cy - 30, 22, 40, 11);
    ctx.fill();
    ctx.beginPath();
    ctx.arc(cx, cy, 22, 0.15 * Math.PI, 0.85 * Math.PI);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(cx, cy + 22);
    ctx.lineTo(cx, cy + 32);
    ctx.stroke();
  });
  callButton(ctx, W - 170, row1, 'keypad', (cx, cy) => {
    for (let r = -1; r <= 1; r++) {
      for (let c = -1; c <= 1; c++) {
        circle(ctx, cx + c * 20, cy + r * 20, 6);
        ctx.fill();
      }
    }
  });

  circle(ctx, W / 2, 1300, 82);
  ctx.fillStyle = RED;
  ctx.fill();
  handsetGlyph(ctx, W / 2, 1300, Math.PI);
  homeIndicator(ctx);
}

function incomingCall(ctx: CanvasRenderingContext2D, input: ScreenDrawInput, subtitle: string, accent: string): void {
  const W = SCREEN_PX_W;
  wallpaper(ctx, accent === AMBER ? 'rgba(232, 165, 75, 0.5)' : 'rgba(52, 195, 143, 0.48)', 0.58);
  statusBar(ctx, clockTime());

  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = accent;
  ctx.font = `500 34px ${SANS}`;
  ctx.fillText('Incoming call', W / 2, 262);
  ctx.fillStyle = INK;
  ctx.font = `600 76px ${SANS}`;
  ctx.fillText('RentUrRide AI', W / 2, 352);
  ctx.fillStyle = INK_SOFT;
  ctx.font = `500 32px ${SANS}`;
  ctx.fillText(subtitle, W / 2, 408);

  const cy = 700;
  for (let i = 0; i < 3; i++) {
    const phase = (input.timeSec * 0.85 + i / 3) % 1;
    circle(ctx, W / 2, cy, 120 + phase * 155);
    ctx.strokeStyle = accent;
    ctx.globalAlpha = (1 - phase) * 0.55;
    ctx.lineWidth = 4;
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
  circle(ctx, W / 2, cy, 118);
  const g = ctx.createLinearGradient(0, cy - 118, 0, cy + 118);
  g.addColorStop(0, '#323635');
  g.addColorStop(1, '#1d201f');
  ctx.fillStyle = g;
  ctx.fill();
  ctx.fillStyle = INK;
  ctx.font = `600 84px ${SANS}`;
  ctx.textBaseline = 'middle';
  ctx.fillText('AI', W / 2, cy + 4);
  ctx.textBaseline = 'alphabetic';

  const by = 1270;
  circle(ctx, 180, by, 84);
  ctx.fillStyle = RED;
  ctx.fill();
  handsetGlyph(ctx, 180, by, Math.PI);
  const pulse = 1 + Math.max(0, Math.sin(input.timeSec * 5)) * 0.06;
  circle(ctx, W - 180, by, 84 * pulse);
  ctx.fillStyle = '#30B566';
  ctx.fill();
  handsetGlyph(ctx, W - 180, by, 0);
  ctx.fillStyle = INK;
  ctx.font = `500 28px ${SANS}`;
  ctx.fillText('Decline', 180, by + 132);
  ctx.fillText('Accept', W - 180, by + 132);
  homeIndicator(ctx);
}

function ownerKeypad(ctx: CanvasRenderingContext2D, input: ScreenDrawInput, confirmed: boolean): void {
  const W = SCREEN_PX_W;
  wallpaper(ctx, confirmed ? 'rgba(52, 195, 143, 0.48)' : 'rgba(232, 165, 75, 0.42)', 0.55);
  statusBar(ctx, clockTime());
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = confirmed ? EMERALD : AMBER;
  ctx.font = `500 34px ${SANS}`;
  ctx.fillText(confirmed ? 'You pressed 1' : 'Press 1 free · 2 not free', W / 2, 262);
  ctx.fillStyle = INK;
  ctx.font = `600 76px ${SANS}`;
  ctx.fillText('RentUrRide AI', W / 2, 352);

  const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];
  keys.forEach((k, idx) => {
    const col = idx % 3;
    const row = Math.floor(idx / 3);
    const x = 170 + col * 190;
    const y = 620 + row * 196;
    const litYes = confirmed && k === '1';
    const cueYes = !confirmed && k === '1';
    const cueNo = !confirmed && k === '2';
    circle(ctx, x, y, 80);
    if (litYes) {
      ctx.fillStyle = EMERALD;
      ctx.globalAlpha = 0.85 + Math.sin(input.timeSec * 3) * 0.15;
    } else if (cueYes) {
      ctx.fillStyle = 'rgba(52, 195, 143, 0.24)';
    } else if (cueNo) {
      ctx.fillStyle = 'rgba(232, 165, 75, 0.2)';
    } else {
      ctx.fillStyle = 'rgba(242, 238, 230, 0.12)';
    }
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.fillStyle = litYes ? '#05140e' : cueYes ? EMERALD : cueNo ? AMBER : INK;
    ctx.font = `500 70px ${SANS}`;
    ctx.textBaseline = 'middle';
    ctx.fillText(k, x, y + 2);
  });
  ctx.textBaseline = 'alphabetic';
  circle(ctx, W / 2, 1300, 82);
  ctx.fillStyle = RED;
  ctx.fill();
  handsetGlyph(ctx, W / 2, 1300, Math.PI);
  homeIndicator(ctx);
}

function paymentBanner(ctx: CanvasRenderingContext2D, t: number, text: string): void {
  const drop = Math.min(1, t);
  const y = 730 + (1 - drop) * 48;
  const x = 32;
  const w = SCREEN_PX_W - 64;
  ctx.save();
  ctx.globalAlpha = drop;
  rr(ctx, x, y, w, 174, 38);
  ctx.fillStyle = 'rgba(20, 28, 24, 0.96)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(52, 195, 143, 0.5)';
  ctx.lineWidth = 2.5;
  ctx.stroke();
  appIcon(ctx, x + 26, y + 30, 68);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = INK;
  ctx.font = `700 30px ${SANS}`;
  ctx.fillText('RentUrRide', x + 118, y + 62);
  ctx.fillStyle = INK_FAINT;
  ctx.font = `500 24px ${SANS}`;
  ctx.textAlign = 'right';
  ctx.fillText('now', x + w - 28, y + 62);
  ctx.textAlign = 'left';
  ctx.fillStyle = INK_SOFT;
  ctx.font = `500 27px ${SANS}`;
  wrap(ctx, text, x + 118, y + 104, w - 148, 34, 2);
  ctx.restore();
}

export function createPhoneScreenCanvas(): ScreenCanvasHandle {
  const canvas = document.createElement('canvas');
  canvas.width = SCREEN_PX_W;
  canvas.height = SCREEN_PX_H;
  const ctx = canvas.getContext('2d');

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 8;
  texture.generateMipmaps = true;

  const draw = (input: ScreenDrawInput) => {
    if (!ctx) return;
    ctx.clearRect(0, 0, SCREEN_PX_W, SCREEN_PX_H);
    const { role, sceneState, renterDomState, ownerDomState, isPreview } = input;

    if (role === 'renter') {
      if (!isPreview) {
        if (sceneState === 'payment_ready') {
          inCall(ctx, input, formatElapsed(input.elapsedSec), INK_SOFT, 0.55, EMERALD);
          paymentBanner(ctx, input.stateSec * 2.5, input.paymentText || 'Car confirmed. Pay with the Paystack test link.');
        } else if (renterDomState === 'ringing') {
          incomingCall(ctx, input, 'Callback with owner update', EMERALD);
        } else if (renterDomState === 'calling') {
          inCall(ctx, input, 'Calling...', EMERALD, 0.25, EMERALD);
        } else if (renterDomState === 'held') {
          inCall(ctx, input, 'On hold · Checking owner', AMBER, 0.14, AMBER);
        } else if (renterDomState === 'connected') {
          inCall(ctx, input, formatElapsed(input.elapsedSec), INK_SOFT, 1, EMERALD);
        } else {
          standbyScreen(ctx, input);
        }
      } else if (sceneState === 'idle') {
        standbyScreen(ctx, input);
      } else if (sceneState === 'renter_connected') {
        inCall(ctx, input, formatElapsed(input.elapsedSec), INK_SOFT, 1, EMERALD);
      } else if (sceneState === 'owner_ringing') {
        inCall(ctx, input, 'On hold · Checking owner', AMBER, 0.14, AMBER);
      } else {
        inCall(ctx, input, formatElapsed(input.elapsedSec), INK_SOFT, 0.55, EMERALD);
        paymentBanner(ctx, input.stateSec * 2.5, 'Car confirmed. Pay with the Paystack test link.');
      }
    } else if (!isPreview) {
      if (sceneState === 'payment_ready') {
        ownerKeypad(ctx, input, true);
      } else if (ownerDomState === 'connected') {
        ownerKeypad(ctx, input, false);
      } else if (ownerDomState === 'ringing') {
        incomingCall(ctx, input, 'Booking check for your car', AMBER);
      } else {
        standbyScreen(ctx, input);
      }
    } else if (sceneState === 'owner_ringing') {
      incomingCall(ctx, input, 'Booking check for your car', AMBER);
    } else if (sceneState === 'payment_ready') {
      ownerKeypad(ctx, input, true);
    } else {
      standbyScreen(ctx, input);
    }

    texture.needsUpdate = true;
  };

  return {
    texture,
    draw,
    dispose: () => {
      texture.dispose();
    },
  };
}
