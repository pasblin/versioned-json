import { z as z3v4 } from 'zod3/v4';

import { defineAdapterSuite } from './index.testkit.js';

// The `zod/v4` subpath exists from zod 3.25 only. The zod 3 floor CI job
// excludes this file (`--exclude "**/*.zod3v4.test.ts"`).

defineAdapterSuite([
  {
    name: 'zod 3.25 zod/v4',
    z: z3v4,
    literalCode: 'ZOD_invalid_value',
    literalMessage: 'Invalid input: expected 4',
    enumCode: 'ZOD_invalid_value',
    formatCode: 'ZOD_invalid_format',
    typeMessage: 'Invalid input: expected string, received number',
  },
]);
