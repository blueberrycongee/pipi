import { View } from "nsh";
import type { CoatId } from "../mascot/geometry";
import { PersonaAvatar } from "./PersonaAvatar";

export interface GroupMemberRef {
  personaId: string;
  avatar?: string;
  coat?: CoatId;
}

export function GroupAvatar(props: { members: GroupMemberRef[]; size: number; testID?: string }) {
  const { members, size } = props;
  const count = members.length;
  if (count === 0) {
    return (
      <View testID={props.testID} class="bg-muted" style={{ width: size, height: size, borderRadius: size * 0.28 }} />
    );
  }
  if (count === 1) {
    const m = members[0];
    return <PersonaAvatar avatar={m?.avatar} coat={m?.coat} size={size} framed testID={props.testID} />;
  }
  const layout = computeLayout(count, size);
  return (
    <View
      testID={props.testID}
      class="bg-muted"
      style={{
        width: size,
        height: size,
        borderRadius: size * 0.28,
        overflow: "hidden",
        position: "relative",
      }}
    >
      {layout.map((pos, i) => {
        const m = members[i];
        if (!m) return null;
        return (
          <View
            style={{
              position: "absolute",
              left: pos.x,
              top: pos.y,
              width: pos.w,
              height: pos.h,
            }}
          >
            <PersonaAvatar avatar={m.avatar} coat={m.coat} size={Math.min(pos.w, pos.h)} framed />
          </View>
        );
      })}
    </View>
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
