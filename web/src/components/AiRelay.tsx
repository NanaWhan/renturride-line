import { useFrame } from '@react-three/fiber';
import { useMemo, useRef } from 'react';
import * as THREE from 'three';
import type { DemoSceneState } from '../types';

export interface AiRelayProps {
  sceneState: DemoSceneState;
  reducedMotion: boolean;
  span: number;
  y: number;
}

const NEUTRAL = new THREE.Color('#8f8a80');
const EMERALD = new THREE.Color('#34C38F');
const LIME = new THREE.Color('#8CE8BE');
const AMBER = new THREE.Color('#E8A54B');
const WARM = new THREE.Color('#F2EEE6');

interface Targets {
  ampL: number;
  ampR: number;
  pulseL: number;
  pulseR: number;
  dirL: number;
  dirR: number;
  speedL: number;
  speedR: number;
  alpha: number;
  colL: THREE.Color;
  colR: THREE.Color;
  core: THREE.Color;
  coreLevel: number;
  ringSpeed: number;
}

function targetsFor(state: DemoSceneState): Targets {
  switch (state) {
    case 'renter_connected':
      return {
        ampL: 0.3,
        ampR: 0.035,
        pulseL: 1.35,
        pulseR: 0.15,
        dirL: 1,
        dirR: 1,
        speedL: 1.15,
        speedR: 0.35,
        alpha: 1,
        colL: EMERALD,
        colR: NEUTRAL,
        core: EMERALD,
        coreLevel: 1.15,
        ringSpeed: 0.85,
      };
    case 'owner_ringing':
      return {
        ampL: 0.065,
        ampR: 0.32,
        pulseL: 0.3,
        pulseR: 1.55,
        dirL: 1,
        dirR: 1,
        speedL: 0.45,
        speedR: 1.45,
        alpha: 1,
        colL: EMERALD,
        colR: AMBER,
        core: AMBER,
        coreLevel: 1.25,
        ringSpeed: 1.35,
      };
    case 'payment_ready':
      return {
        ampL: 0.18,
        ampR: 0.18,
        pulseL: 1.25,
        pulseR: 1.25,
        dirL: -1,
        dirR: -1,
        speedL: 1.05,
        speedR: 1.05,
        alpha: 1,
        colL: LIME,
        colR: EMERALD,
        core: EMERALD,
        coreLevel: 1.45,
        ringSpeed: 0.7,
      };
    default:
      return {
        ampL: 0.045,
        ampR: 0.045,
        pulseL: 0.28,
        pulseR: 0.28,
        dirL: 1,
        dirR: 1,
        speedL: 0.32,
        speedR: 0.32,
        alpha: 0.62,
        colL: NEUTRAL,
        colR: NEUTRAL,
        core: WARM,
        coreLevel: 0.42,
        ringSpeed: 0.22,
      };
  }
}

const strandVertex = /* glsl */ `
  uniform float uTime;
  uniform float uSpan;
  uniform float uAmpL;
  uniform float uAmpR;
  uniform float uDirL;
  uniform float uDirR;
  uniform float uFreq;
  uniform float uPhase;
  uniform float uSpread;
  uniform float uThickness;
  varying float vU;
  varying float vV;
  void main() {
    float x = position.x;
    float u = (x + uSpan * 0.5) / uSpan;
    float side = smoothstep(0.44, 0.56, u);
    float amp = mix(uAmpL, uAmpR, side);
    float dir = mix(uDirL, uDirR, side);
    float taper = smoothstep(0.0, 0.14, u) * smoothstep(1.0, 0.86, u);
    float centre = 1.0 + 1.85 * exp(-pow((u - 0.5) / 0.11, 2.0));
    float wave = sin(x * uFreq - uTime * 2.8 * dir + uPhase) * 0.62 + sin(x * uFreq * 2.27 - uTime * 4.4 * dir + uPhase * 1.7) * 0.38;
    float fan = uSpread * pow(abs(u - 0.5) * 2.0, 1.35);
    float y = wave * amp * centre * taper + fan + position.y * uThickness;
    vU = u;
    vV = position.y * 2.0;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(x, y, position.z, 1.0);
  }
`;

const strandFragment = /* glsl */ `
  uniform float uTime;
  uniform float uAlpha;
  uniform float uPulseL;
  uniform float uPulseR;
  uniform float uDirL;
  uniform float uDirR;
  uniform float uSeed;
  uniform vec3 uColL;
  uniform vec3 uColR;
  varying float vU;
  varying float vV;
  void main() {
    float side = smoothstep(0.42, 0.58, vU);
    vec3 col = mix(uColL, uColR, side);
    float ends = smoothstep(0.0, 0.06, vU) * smoothstep(1.0, 0.94, vU);
    float edge = 1.0 - pow(abs(vV), 2.0);
    float travelL = pow(fract(vU * 3.0 - uTime * 0.85 * uDirL + uSeed), 8.0);
    float travelR = pow(fract(vU * 3.0 - uTime * 0.85 * uDirR + uSeed), 8.0);
    float pulse = (travelL * uPulseL * (1.0 - side) + travelR * uPulseR * side) * 2.8;
    float centreGlow = exp(-pow((vU - 0.5) / 0.09, 2.0)) * 0.7;
    float a = (0.48 + pulse + centreGlow) * ends * edge * uAlpha;
    gl_FragColor = vec4(col * (1.0 + pulse * 0.9), a);
  }
`;

const haloFragment = /* glsl */ `
  uniform vec3 uColor;
  uniform float uLevel;
  varying vec2 vUv;
  void main() {
    float d = distance(vUv, vec2(0.5));
    float g = exp(-pow(d / 0.2, 2.0)) * 0.6 + exp(-pow(d / 0.44, 2.0)) * 0.22;
    gl_FragColor = vec4(uColor, g * uLevel);
  }
`;

const haloVertex = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const STRANDS = [
  { freq: 3.1, phase: 0.0, spread: 0.0, thickness: 0.024, seed: 0.0 },
  { freq: 4.3, phase: 1.3, spread: 0.12, thickness: 0.014, seed: 0.31 },
  { freq: 2.4, phase: 2.6, spread: -0.12, thickness: 0.014, seed: 0.62 },
  { freq: 5.6, phase: 0.7, spread: 0.25, thickness: 0.009, seed: 0.17 },
  { freq: 3.7, phase: 3.9, spread: -0.25, thickness: 0.009, seed: 0.83 },
  { freq: 6.8, phase: 5.1, spread: 0.39, thickness: 0.006, seed: 0.47 },
  { freq: 2.0, phase: 4.4, spread: -0.39, thickness: 0.006, seed: 0.71 },
];

const PACKETS = [
  { side: -1, offset: 0.0, lane: 0.0 },
  { side: -1, offset: 0.2, lane: 0.1 },
  { side: -1, offset: 0.4, lane: -0.1 },
  { side: -1, offset: 0.6, lane: 0.06 },
  { side: -1, offset: 0.8, lane: -0.06 },
  { side: 1, offset: 0.0, lane: 0.0 },
  { side: 1, offset: 0.2, lane: -0.1 },
  { side: 1, offset: 0.4, lane: 0.1 },
  { side: 1, offset: 0.6, lane: -0.06 },
  { side: 1, offset: 0.8, lane: 0.06 },
];

export function AiRelay({ sceneState, reducedMotion, span, y }: AiRelayProps) {
  const coreMatRef = useRef<THREE.MeshStandardMaterial>(null);
  const ring1Ref = useRef<THREE.Mesh>(null);
  const ring2Ref = useRef<THREE.Mesh>(null);
  const ring1MatRef = useRef<THREE.MeshStandardMaterial>(null);
  const ring2MatRef = useRef<THREE.MeshStandardMaterial>(null);
  const lightRef = useRef<THREE.PointLight>(null);
  const packetRefs = useRef<(THREE.Mesh | null)[]>([]);
  const packetMatRefs = useRef<(THREE.MeshStandardMaterial | null)[]>([]);
  const timeRef = useRef(0);

  const stripGeo = useMemo(() => new THREE.PlaneGeometry(span, 1, 260, 1), [span]);

  const strandMats = useMemo(
    () =>
      STRANDS.map(
        (s) =>
          new THREE.ShaderMaterial({
            vertexShader: strandVertex,
            fragmentShader: strandFragment,
            transparent: true,
            depthWrite: false,
            depthTest: false,
            blending: THREE.AdditiveBlending,
            uniforms: {
              uTime: { value: 0 },
              uSpan: { value: span },
              uAmpL: { value: 0.045 },
              uAmpR: { value: 0.045 },
              uDirL: { value: 1 },
              uDirR: { value: 1 },
              uFreq: { value: s.freq },
              uPhase: { value: s.phase },
              uSpread: { value: s.spread },
              uThickness: { value: s.thickness },
              uAlpha: { value: 0.62 },
              uPulseL: { value: 0.28 },
              uPulseR: { value: 0.28 },
              uSeed: { value: s.seed },
              uColL: { value: NEUTRAL.clone() },
              uColR: { value: NEUTRAL.clone() },
            },
          }),
      ),
    [span],
  );

  const haloMat = useMemo(
    () =>
      new THREE.ShaderMaterial({
        vertexShader: haloVertex,
        fragmentShader: haloFragment,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        uniforms: { uColor: { value: WARM.clone() }, uLevel: { value: 0.3 } },
      }),
    [],
  );

  useFrame((_, delta) => {
    const dt = Math.min(delta, 0.05);
    if (!reducedMotion) timeRef.current += dt;
    const t = timeRef.current;
    const target = targetsFor(sceneState);
    const k = dt * 3.6;

    for (const mat of strandMats) {
      const u = mat.uniforms;
      u.uTime.value = t;
      u.uAmpL.value = THREE.MathUtils.lerp(u.uAmpL.value as number, target.ampL, k);
      u.uAmpR.value = THREE.MathUtils.lerp(u.uAmpR.value as number, target.ampR, k);
      u.uDirL.value = target.dirL;
      u.uDirR.value = target.dirR;
      u.uPulseL.value = THREE.MathUtils.lerp(u.uPulseL.value as number, reducedMotion ? 0 : target.pulseL, k);
      u.uPulseR.value = THREE.MathUtils.lerp(u.uPulseR.value as number, reducedMotion ? 0 : target.pulseR, k);
      u.uAlpha.value = THREE.MathUtils.lerp(u.uAlpha.value as number, target.alpha, k);
      (u.uColL.value as THREE.Color).lerp(target.colL, k);
      (u.uColR.value as THREE.Color).lerp(target.colR, k);
    }

    (haloMat.uniforms.uColor.value as THREE.Color).lerp(target.core, k);
    haloMat.uniforms.uLevel.value = THREE.MathUtils.lerp(haloMat.uniforms.uLevel.value as number, target.coreLevel * 0.58, k);

    const speech = reducedMotion ? 1 : 0.84 + Math.sin(t * 7.3) * 0.09 + Math.sin(t * 11.7) * 0.07;
    if (coreMatRef.current) {
      coreMatRef.current.emissive.lerp(target.core, k);
      coreMatRef.current.emissiveIntensity = THREE.MathUtils.lerp(
        coreMatRef.current.emissiveIntensity,
        target.coreLevel * 2.4 * speech,
        k * 2,
      );
    }

    if (ring1Ref.current && !reducedMotion) {
      ring1Ref.current.rotation.z += dt * target.ringSpeed;
      ring1Ref.current.rotation.x = Math.PI / 2.25 + Math.sin(t * 0.9) * 0.14;
    }
    if (ring2Ref.current && !reducedMotion) {
      ring2Ref.current.rotation.z -= dt * target.ringSpeed * 0.72;
      ring2Ref.current.rotation.y = Math.cos(t * 0.75) * 0.25;
    }
    if (ring1MatRef.current) {
      ring1MatRef.current.emissive.lerp(target.core, k);
      ring1MatRef.current.emissiveIntensity = THREE.MathUtils.lerp(ring1MatRef.current.emissiveIntensity, target.coreLevel * 0.95, k);
    }
    if (ring2MatRef.current) {
      ring2MatRef.current.emissive.lerp(target.colL, k);
      ring2MatRef.current.emissiveIntensity = THREE.MathUtils.lerp(ring2MatRef.current.emissiveIntensity, target.coreLevel * 0.6, k);
    }

    if (lightRef.current) {
      lightRef.current.color.lerp(target.core, k);
      lightRef.current.intensity = THREE.MathUtils.lerp(lightRef.current.intensity, target.coreLevel * 3.4, k);
    }

    const half = span * 0.48;
    const innerEdge = 0.46;
    for (let i = 0; i < PACKETS.length; i++) {
      const mesh = packetRefs.current[i];
      const mat = packetMatRefs.current[i];
      if (!mesh || !mat) continue;
      const p = PACKETS[i];
      const isLeft = p.side < 0;
      const dir = isLeft ? target.dirL : target.dirR;
      const speed = isLeft ? target.speedL : target.speedR;
      const amp = isLeft ? target.ampL : target.ampR;
      const power = isLeft ? target.pulseL : target.pulseR;
      const col = isLeft ? target.colL : target.colR;

      const raw = reducedMotion ? (p.offset + 0.35) % 1 : (((t * speed * 0.55 + p.offset) % 1) + 1) % 1;
      const prog = dir > 0 ? raw : 1 - raw;
      const x = isLeft ? THREE.MathUtils.lerp(-half, -innerEdge, prog) : THREE.MathUtils.lerp(innerEdge, half, prog);
      const envelope = Math.sin(prog * Math.PI);
      const waveY = Math.sin(x * 3.4 - t * 3.2 * dir + p.offset * 6.28) * amp * 0.75 + p.lane * (1 - prog * 0.65);

      mesh.position.set(x, waveY, 0.08);
      const scale = (0.35 + power * 0.55) * envelope;
      mesh.scale.set(scale * 3.4, scale * 0.45, scale * 0.45);
      mat.emissive.lerp(col, k);
      mat.emissiveIntensity = THREE.MathUtils.lerp(mat.emissiveIntensity, power * 2.2 * envelope + 0.15, k * 2);
      mat.opacity = Math.min(1, envelope * (0.25 + power * 0.65));
    }
  });

  return (
    <group position={[0, y, 0]}>
      <mesh position={[0, 0, -0.3]} material={haloMat} renderOrder={1}>
        <planeGeometry args={[3.4, 3.4]} />
      </mesh>

      {strandMats.map((mat, idx) => (
        <mesh key={STRANDS[idx].seed} geometry={stripGeo} material={mat} renderOrder={3} />
      ))}

      {PACKETS.map((p, idx) => (
        <mesh
          key={`${String(p.side)}-${String(p.offset)}`}
          ref={(el) => {
            packetRefs.current[idx] = el;
          }}
          renderOrder={4}
        >
          <sphereGeometry args={[0.02, 12, 12]} />
          <meshStandardMaterial
            ref={(el) => {
              packetMatRefs.current[idx] = el;
            }}
            color="#ffffff"
            emissive="#34C38F"
            emissiveIntensity={1}
            transparent
            opacity={0.8}
            depthWrite={false}
            toneMapped={false}
          />
        </mesh>
      ))}

      <mesh renderOrder={2}>
        <sphereGeometry args={[0.44, 64, 64]} />
        <meshPhysicalMaterial
          color="#e6ece8"
          metalness={0}
          roughness={0.04}
          transmission={1}
          thickness={0.7}
          ior={1.42}
          clearcoat={1}
          clearcoatRoughness={0.02}
          envMapIntensity={1.4}
          transparent
          depthWrite={false}
        />
      </mesh>

      <mesh>
        <sphereGeometry args={[0.08, 32, 32]} />
        <meshStandardMaterial ref={coreMatRef} color="#0c0d0d" emissive="#F2EEE6" emissiveIntensity={0.6} toneMapped={false} />
      </mesh>

      <mesh ref={ring1Ref} rotation={[Math.PI / 2.25, 0, 0]}>
        <torusGeometry args={[0.48, 0.008, 16, 128]} />
        <meshStandardMaterial
          ref={ring1MatRef}
          color="#7a7c7e"
          emissive="#34C38F"
          emissiveIntensity={0.4}
          metalness={0.9}
          roughness={0.22}
          toneMapped={false}
        />
      </mesh>

      <mesh ref={ring2Ref} rotation={[Math.PI / 3.2, 0.35, 0]}>
        <torusGeometry args={[0.58, 0.005, 16, 128]} />
        <meshStandardMaterial
          ref={ring2MatRef}
          color="#5e6062"
          emissive="#34C38F"
          emissiveIntensity={0.25}
          metalness={0.85}
          roughness={0.28}
          toneMapped={false}
        />
      </mesh>

      <pointLight ref={lightRef} distance={6.5} decay={2} intensity={1} />
    </group>
  );
}
