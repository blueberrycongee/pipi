import { tr } from "../lib/i18n";
import type { CoatId } from "../mascot/geometry";

export function coatName(id: CoatId): string {
  switch (id) {
    case "ghost":
      return tr("Ghost", "小白");
    case "cow":
      return tr("Cow cat", "奶牛猫");
    case "calico":
      return tr("Calico", "三花");
    case "ginger":
      return tr("Ginger", "橘猫");
    case "black":
      return tr("Black cat", "黑猫");
    case "blue":
      return tr("British blue", "蓝猫");
    case "siamese":
      return tr("Siamese", "暹罗");
    case "shiba":
      return tr("Shiba", "柴犬");
    case "husky":
      return tr("Husky", "哈士奇");
    case "border":
      return tr("Collie", "边牧");
    case "shepherd":
      return tr("Shepherd", "德牧");
    case "golden":
      return tr("Golden", "金毛");
    case "rottweiler":
      return tr("Rottweiler", "罗威纳");
    case "dalmatian":
      return tr("Dalmatian", "斑点狗");
    case "classic":
      return tr("Classic cat", "经典小猫");
  }
}
