import { computed, View } from "nsh";
import type { CoatId } from "../mascot/geometry";
import { PersonaAvatar } from "./PersonaAvatar";

export interface GroupMemberRef {
  personaId: string;
  avatar?: string;
  coat?: CoatId;
}

type Tile = { x: number; y: number; size: number };

/** WeChat/Apple-style equal-square grid inside a squircle group avatar. */
function gridMetrics(count: number, size: number) {
  // At the rail's 44pt size this lands on the designer's even 3.5–4pt outer
  // margin and 2pt gutter; smaller list icons stay crisp rather than padding-heavy.
  const pad = size <= 22 ? 1.5 : size >= 40 ? 3.5 : Math.max(2, Math.round(size * 0.08));
  const gap = size <= 22 ? 1 : size >= 40 ? 2 : Math.max(1.5, Math.round(size * 0.05));
  const inner = size - pad * 2;
  const tile = (inner - gap) / 2;
  return { pad, gap, tile };
}

function computeLayout(count: number, size: number): Tile[] {
  if (count < 2) return [];
  const { pad, gap, tile } = gridMetrics(count, size);
  if (count === 2) {
    const y = pad + (size - pad * 2 - tile) / 2;
    return [
      { x: pad, y, size: tile },
      { x: pad + tile + gap, y, size: tile },
    ];
  }
  if (count === 3) {
    const topX = pad + (tile + gap) / 2;
    const bottomY = pad + tile + gap;
    return [
      { x: topX, y: pad, size: tile },
      { x: pad, y: bottomY, size: tile },
      { x: pad + tile + gap, y: bottomY, size: tile },
    ];
  }
  return [
    { x: pad, y: pad, size: tile },
    { x: pad + tile + gap, y: pad, size: tile },
    { x: pad, y: pad + tile + gap, size: tile },
    { x: pad + tile + gap, y: pad + tile + gap, size: tile },
  ];
}

export function GroupAvatar(props: { members: GroupMemberRef[]; size: number; testID?: string; onPrimary?: boolean }) {
  const members = computed(() => props.members);
  const size = () => props.size;
  const slots = computed(() => {
    const list = members();
    const s = size();
    if (list.length <= 1) return [];
    return computeLayout(Math.min(list.length, 4), s)
      .map((pos, i) => {
        const member = list[i];
        return member ? { key: `${i}:${member.personaId}`, member, pos } : null;
      })
      .filter((slot): slot is NonNullable<typeof slot> => slot !== null);
  });

  return (
    <If
      when={members().length === 1}
      else={
        <View
          testID={props.testID}
          class={`corner-squircle border-[0.5px] ${props.onPrimary ? "border-white/25 bg-card/95" : "border-hairline bg-sunken dark:bg-card/85"}`}
          style={{
            width: size(),
            height: size(),
            borderRadius: Math.max(4, Math.round(size() * 0.24)),
            overflow: "hidden",
            position: "relative",
          }}
        >
          <Each of={slots()} key={(slot) => slot.key}>
            {(slotRef) => {
              return (
                <View
                  class="items-center justify-center overflow-hidden bg-card/72 dark:bg-background/35"
                  style={{
                    position: "absolute",
                    left: slotRef().pos.x,
                    top: slotRef().pos.y,
                    width: slotRef().pos.size,
                    height: slotRef().pos.size,
                    borderRadius: Math.max(2, Math.round(slotRef().pos.size * 0.24)),
                  }}
                >
                  <PersonaAvatar
                    avatar={() => slotRef().member.avatar}
                    coat={() => slotRef().member.coat}
                    size={slotRef().member.avatar ? slotRef().pos.size : Math.max(1, Math.round(slotRef().pos.size * 0.84))}
                    framed={Boolean(slotRef().member.avatar)}
                  />
                </View>
              );
            }}
          </Each>
        </View>
      }
    >
      <PersonaAvatar
        avatar={() => members()[0]?.avatar}
        coat={() => members()[0]?.coat}
        size={size()}
        framed
        testID={props.testID}
      />
    </If>
  );
}
