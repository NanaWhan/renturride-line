import { useEffect, useState } from 'react';
import type { DemoSceneState, LiveCallSnapshot, OwnerDomState, RenterDomState } from './types';

function asRenterState(raw: string | null | undefined): RenterDomState {
  if (raw === 'calling' || raw === 'connected' || raw === 'held' || raw === 'ringing') return raw;
  return 'idle';
}

function asOwnerState(raw: string | null | undefined): OwnerDomState {
  if (raw === 'ringing' || raw === 'connected') return raw;
  return 'idle';
}

function readSnapshotFromDom(): LiveCallSnapshot {
  const paymentLink = document.getElementById('payment-link');
  const paymentReady = Boolean(paymentLink && !paymentLink.hidden);
  const renterDomState = asRenterState(document.getElementById('renter-panel')?.getAttribute('data-state'));
  const ownerDomState = asOwnerState(document.getElementById('owner-panel')?.getAttribute('data-state'));
  const renterStatus = document.getElementById('renter-status')?.textContent?.trim() ?? 'Ready';
  const ownerStatus = document.getElementById('owner-status')?.textContent?.trim() ?? 'Waiting for calls';
  const paymentStatus = document.getElementById('payment-status')?.textContent?.trim() ?? 'Waiting for owner confirmation.';

  let liveState: DemoSceneState = 'idle';
  if (paymentReady) {
    liveState = 'payment_ready';
  } else if (ownerDomState === 'ringing' || ownerDomState === 'connected') {
    liveState = 'owner_ringing';
  } else if (renterDomState !== 'idle') {
    liveState = 'renter_connected';
  }

  return {
    liveState,
    isLiveCall: liveState !== 'idle',
    renterDomState,
    ownerDomState,
    renterStatus,
    ownerStatus,
    paymentReady,
    paymentStatus,
  };
}

export function useLiveCallSync(): LiveCallSnapshot {
  const [snapshot, setSnapshot] = useState<LiveCallSnapshot>(() => readSnapshotFromDom());

  useEffect(() => {
    const sync = () => setSnapshot(readSnapshotFromDom());
    const attrTargets = [
      document.getElementById('renter-panel'),
      document.getElementById('owner-panel'),
      document.getElementById('payment-link'),
    ].filter((el): el is HTMLElement => el !== null);

    const textTargets = [
      document.getElementById('renter-status'),
      document.getElementById('owner-status'),
      document.getElementById('payment-status'),
    ].filter((el): el is HTMLElement => el !== null);

    if (attrTargets.length === 0 && textTargets.length === 0) return;

    const observer = new MutationObserver(sync);
    for (const el of attrTargets) {
      observer.observe(el, { attributes: true, attributeFilter: ['data-state', 'hidden'] });
    }
    for (const el of textTargets) {
      observer.observe(el, { childList: true, characterData: true, subtree: true });
    }
    sync();
    return () => observer.disconnect();
  }, []);

  return snapshot;
}
