import { z } from 'zod';

export const event = <Name extends string, Shape extends z.ZodRawShape>(name: Name, properties: Shape) =>
  z.strictObject({ name: z.literal(name), properties: z.strictObject(properties) });
