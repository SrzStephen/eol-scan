import YAML from 'yaml';

/**
 * CloudFormation intrinsic short-form tags, accepted as opaque values so parsing never fails on them.
 * Each tag is registered for scalar, sequence and map nodes; the resolved value is a plain placeholder
 * string, so these nodes are never mistaken for a literal value.
 */
export const CFN_TAGS = ['!Ref', '!Sub', '!GetAtt', '!If', '!Join', '!Select', '!Split', '!FindInMap', '!ImportValue', '!Base64', '!Equals', '!Not', '!And', '!Or', '!Condition', '!GetAZs', '!Cidr', '!Transform']
  .flatMap((tag): (YAML.ScalarTag | YAML.CollectionTag)[] => [
    { tag, resolve: (value: string) => `\u0000cfn${value}` },
    { tag, collection: 'seq' },
    { tag, collection: 'map' },
  ]);

/** Parses a CloudFormation template (YAML or JSON; JSON is YAML). Throws on the first syntax error. */
export function parseCfn(text: string): YAML.Document.Parsed {
  const doc = YAML.parseDocument(text, { keepSourceTokens: true, customTags: CFN_TAGS });
  if (doc.errors[0]) throw doc.errors[0];
  return doc;
}
