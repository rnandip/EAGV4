// The JSON Schema every AI reply must follow, and a small validator for it.
// (Libraries like Ajv compile schemas with `new Function`, which Chrome extensions are not allowed to run.)

export const RECS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'picks'],
  properties: {
    summary: {
      type: 'string',
      minLength: 1,
      maxLength: 300,
      description: 'One or two sentences answering the request. If nothing fits, say why.',
    },
    picks: {
      type: 'array',
      minItems: 0,
      maxItems: 5,
      description: 'Movies from the catalog, best first. Empty if nothing fits.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'title', 'reason', 'fit'],
        properties: {
          id: { type: 'integer', description: 'The id from the catalog.' },
          title: { type: 'string', minLength: 1, description: 'The title exactly as in the catalog.' },
          reason: { type: 'string', minLength: 1, maxLength: 200, description: 'One short sentence on why it fits.' },
          fit: { type: 'string', enum: ['strong', 'partial'], description: 'strong = meets every part of the request.' },
        },
      },
    },
  },
};

const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v);

function matchesType(v, type) {
  const t = typeOf(v);
  if (type === 'number') return t === 'number' || t === 'integer';
  return t === type;
}

/**
 * Validate a value against the subset of JSON Schema used here
 * (type, properties, required, additionalProperties, items, enum, min/maxLength, min/maxItems, minimum/maximum).
 * Returns a list of readable errors with paths like "picks[1].id"; empty means valid.
 */
export function validateSchema(value, schema, path = '$') {
  const errors = [];
  const where = path === '$' ? 'The reply' : path.replace(/^\$\.?/, '');

  if (schema.type && !matchesType(value, schema.type)) {
    errors.push(`${where}: expected ${schema.type}, got ${typeOf(value)}`);
    return errors;
  }
  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(`${where}: must be one of ${schema.enum.map((e) => JSON.stringify(e)).join(', ')}, got ${JSON.stringify(value)}`);
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${where}: must not be empty`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      errors.push(`${where}: is ${value.length} characters, the limit is ${schema.maxLength}`);
    }
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${where}: must be at least ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${where}: must be at most ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) errors.push(`${where}: needs at least ${schema.minItems} items`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      errors.push(`${where}: has ${value.length} items, the limit is ${schema.maxItems}`);
    }
    if (schema.items) value.forEach((v, i) => errors.push(...validateSchema(v, schema.items, `${path}[${i}]`)));
  }
  if (typeOf(value) === 'object') {
    for (const key of schema.required || []) {
      if (!(key in value)) errors.push(path === '$' ? `Missing required field "${key}"` : `${where}: missing required field "${key}"`);
    }
    for (const [key, v] of Object.entries(value)) {
      const sub = schema.properties?.[key];
      if (sub) errors.push(...validateSchema(v, sub, `${path}.${key}`));
      else if (schema.additionalProperties === false) errors.push(`${where}: unexpected field "${key}"`);
    }
  }
  return errors;
}

/**
 * The schema as sent to a provider's native structured-output mode, without keywords
 * that provider doesn't support. We still validate the full schema ourselves.
 */
export function nativeSchema(schema, provider) {
  // Gemini keeps array limits; Groq's strict mode documents only types, required, enum and additionalProperties.
  const drop = provider === 'gemini' ? ['minLength', 'maxLength'] : ['minLength', 'maxLength', 'maxItems', 'minItems', 'minimum', 'maximum'];
  const walk = (s) => {
    if (Array.isArray(s)) return s.map(walk);
    if (!s || typeof s !== 'object') return s;
    const out = {};
    for (const [k, v] of Object.entries(s)) {
      if (drop.includes(k)) continue;
      out[k] = k === 'properties' ? Object.fromEntries(Object.entries(v).map(([pk, pv]) => [pk, walk(pv)])) : walk(v);
    }
    return out;
  };
  return walk(schema);
}
