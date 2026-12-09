import { computed, View } from "nsh";
import type { CoatId } from "../mascot/geometry";
import { PersonaAvatar } from "./PersonaAvatar";

export interface GroupMemberRef {
  personaId: string;
  avatar?: string;
  coat?: CoatId;
}

export function GroupAvatar(props: { members: GroupMemberRef[]; size: number; testID?: string }) {
  const members = computed(() => props.members);
  const size = () => props.size;
  const slots = computed(() => {
    const list = members();
    const s = size();
    if (list.length <= 1) return [];
    const layout = computeLayout(list.length, s);
    return layout
      .map((pos, i) => {
        const member = list[i];
        return member ? { key: `${i}:${member.personaId}:${pos.x}:${pos.y}:${pos.w}x${pos.h}`, member, pos } : null;
      })
      .filter((slot): slot is NonNullable<typeof slot> => slot !== null);
  });

  return (
    <If
      when={members().length === 1}
      else={
        <View
          testID={props.testID}
          class="bg-muted"
          style={{
            width: size(),
            height: size(),
            borderRadius: size() * 0.28,
            overflow: "hidden",
            position: "relative",
          }}
        >
          <Each of={slots()} key={(slot) => slot.key}>
            {(slotRef) => {
              const slot = slotRef();
              return (
                <View
                  class="items-center justify-center"
                  style={{
                    position: "absolute",
                    left: slot.pos.x,
                    top: slot.pos.y,
                    width: slot.pos.w,
                    height: slot.pos.h,
                  }}
                >
                  <PersonaAvatar
                    avatar={() => slotRef().member.avatar}
                    coat={() => slotRef().member.coat}
                    size={Math.min(slot.pos.w, slot.pos.h)}
                    framed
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

function computeLayout(count: number, totalSize: number) {
  const gap = Math.max(1, Math.floor(totalSize * 0.04));
  const positions: Array<{ x: number; y: number; w: number; h: number }> = [];
  if (count === 2) {
    const w = Math.floor((totalSize - gap) / 2);
    positions.push({ x: 0, y: 0, w, h: totalSize });
    positions.push({ x: w + gap, y: 0, w, h: totalSize });
  } else if (count === 3) {
    const topH = Math.floor(totalSize * 0.55);
    const botH = totalSize - topH - gap;
    const halfW = Math.floor((totalSize - gap) / 2);
    positions.push({ x: 0, y: 0, w: totalSize, h: topH });
    positions.push({ x: 0, y: topH + gap, w: halfW, h: botH });
    positions.push({ x: halfW + gap, y: topH + gap, w: halfW, h: botH });
  } else {
    const halfW = Math.floor((totalSize - gap) / 2);
    const halfH = Math.floor((totalSize - gap) / 2);
    positions.push({ x: 0, y: 0, w: halfW, h: halfH });
    positions.push({ x: halfW + gap, y: 0, w: halfW, h: halfH });
    positions.push({ x: 0, y: halfH + gap, w: halfW, h: halfH });
    positions.push({ x: halfW + gap, y: halfH + gap, w: halfW, h: halfH });
  }
  return positions;
}
