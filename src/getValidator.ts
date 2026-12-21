import Ajv, { ValidateFunction } from 'ajv';

// Generated clients share schema objects across invocations. Different Ref objects
// can define the same $id, so validators must stay local to their reference set.
const noRef = {};
const validatorsByRef = new WeakMap<object, WeakMap<object, ValidateFunction>>();

export function getValidator(schema: Record<string, unknown>, ref?: object): ValidateFunction {
  const key = ref ?? noRef;
  let validators = validatorsByRef.get(key);
  if (!validators) {
    validators = new WeakMap();
    validatorsByRef.set(key, validators);
  }

  const cached = validators.get(schema);
  if (cached) return cached;

  const ajv = new Ajv();
  if (ref) ajv.addSchema(ref);
  const validator = ajv.compile(schema);
  // JavaScript callers can also pass a boolean JSON Schema.
  if (typeof schema === 'object') validators.set(schema, validator);
  return validator;
}
