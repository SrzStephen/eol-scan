export function checkAliases(
  raw: { result: { name: string }[] },
  aliases: Record<string, Record<string, string>>,
  detectorProducts: string[],
): string[];
