import { isPackageDisabled, setPackageDisabled } from "@/lib/stores/disabled-packages";

const PREFIX = "dropin:";

export function isDropinDisabled(toolName: string): boolean {
  return isPackageDisabled(`${PREFIX}${toolName}`);
}

export function setDropinDisabled(toolName: string, disabled: boolean): void {
  setPackageDisabled(`${PREFIX}${toolName}`, disabled);
}
