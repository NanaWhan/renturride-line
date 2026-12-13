export type DemoSceneState = 'idle' | 'renter_connected' | 'owner_ringing' | 'payment_ready';
export type RenterDomState = 'idle' | 'calling' | 'connected' | 'held' | 'ringing';
export type OwnerDomState = 'idle' | 'ringing' | 'connected';

export interface LiveCallSnapshot {
  liveState: DemoSceneState;
  isLiveCall: boolean;
  renterDomState: RenterDomState;
  ownerDomState: OwnerDomState;
  renterStatus: string;
  ownerStatus: string;
  paymentReady: boolean;
  paymentStatus: string;
}

export interface StateMeta {
  id: DemoSceneState;
  step: number;
  label: string;
  caption: string;
  accent: 'neutral' | 'emerald' | 'amber';
}

export const DEMO_STATES: StateMeta[] = [
  {
    id: 'idle',
    step: 1,
    label: 'Ready',
    caption: 'Both handsets online and ready for a live call.',
    accent: 'neutral',
  },
  {
    id: 'renter_connected',
    step: 2,
    label: 'Renter on call',
    caption: 'Listening to the renter and searching the Accra fleet.',
    accent: 'emerald',
  },
  {
    id: 'owner_ringing',
    step: 3,
    label: 'Owner ringing',
    caption: 'Holding the car and calling the owner to confirm.',
    accent: 'amber',
  },
  {
    id: 'payment_ready',
    step: 4,
    label: 'Payment link',
    caption: 'Owner pressed 1. Paystack test link sent to the renter.',
    accent: 'emerald',
  },
];

export function metaForState(state: DemoSceneState): StateMeta {
  return DEMO_STATES.find((item) => item.id === state) ?? DEMO_STATES[0];
}
