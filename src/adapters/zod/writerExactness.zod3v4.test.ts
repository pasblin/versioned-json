import { z as z3v4 } from 'zod3/v4';

import { defineDialectSuites, defineV4Constructs } from './writerExactness.testkit.js';

// The `zod/v4` subpath exists from zod 3.25 only. The zod 3 floor CI job
// (zod 3.20) excludes this file (`--exclude "**/*.zod3v4.test.ts"`).

defineDialectSuites([
  // eslint-disable-next-line @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access
  { name: 'zod 3.25 zod/v4', z: z3v4, loose: (shape) => (z3v4 as any).looseObject(shape) },
]);

defineV4Constructs([{ name: 'zod 3.25 zod/v4', z: z3v4 }]);
