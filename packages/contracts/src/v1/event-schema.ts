import { z } from 'zod';

export const event = <Name extends string, Shape extends z.ZodRawShape>(name: Name, properties: Shape) =>
  z.strictObject({ name: z.literal(name), properties: z.strictObject(properties) });

/** Of a report that the schema refused: its event, when that is one on the list. */
export const listedName = <Name extends string>(
  { options }: { options: readonly { shape: { name: z.ZodLiteral<Name> } }[] },
  event: unknown,
): Name | undefined => {
  const name = event && typeof event === 'object' && 'name' in event ? event.name : undefined;
  return options.map(({ shape }) => shape.name.value).find((listed) => listed === name);
};
