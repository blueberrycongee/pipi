import { tr } from "../lib/i18n";
import { coatStyleOf, type CoatId, type CoatStyle } from "../mascot/geometry";

export function coatStyleName(style: CoatStyle): string {
  return style === "classic" ? tr("Classic", "经典线条") : tr("Modern", "新版");
}

export function coatName(id: CoatId): string {
  switch (id) {
    case "ghost":
    case "classic":
      return tr("Ghost", "小白");
    case "cow":
    case "classic-cow":
      return tr("Cow cat", "奶牛猫");
    case "calico":
    case "classic-calico":
      return tr("Calico", "三花");
    case "ginger":
    case "classic-ginger":
      return tr("Ginger", "橘猫");
    case "black":
    case "classic-black":
      return tr("Black cat", "黑猫");
    case "blue":
    case "classic-blue":
      return tr("British blue", "蓝猫");
    case "siamese":
    case "classic-siamese":
      return tr("Siamese", "暹罗");
    case "shiba":
    case "classic-shiba":
      return tr("Shiba", "柴犬");
    case "husky":
    case "classic-husky":
      return tr("Husky", "哈士奇");
    case "border":
    case "classic-border":
      return tr("Collie", "边牧");
    case "shepherd":
    case "classic-shepherd":
      return tr("Shepherd", "德牧");
    case "golden":
    case "classic-golden":
      return tr("Golden", "金毛");
    case "rottweiler":
    case "classic-rottweiler":
      return tr("Rottweiler", "罗威纳");
    case "dalmatian":
    case "classic-dalmatian":
      return tr("Dalmatian", "斑点狗");
  }
}

export function coatDisplayName(id: CoatId): string {
  return `${coatName(id)} · ${coatStyleName(coatStyleOf(id))}`;
}
