import { PrismaClient } from "../generated/prisma/client";

const globalForPrisma = globalThis as unknown as {
  prisma: InstanceType<typeof PrismaClient> | undefined;
};

// Prisma 7 requires an adapter or accelerateUrl.
// Configure the appropriate adapter (e.g. @prisma/adapter-neon) when deploying.
export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    adapter: undefined as never, // Will be replaced with real adapter at deploy time
  });

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = prisma;
}
