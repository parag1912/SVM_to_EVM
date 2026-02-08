import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";

// ---------------------------------------------------------------------------
// GET /api/history?wallet=<base58>&cursor=<id>&limit=<n>
// ---------------------------------------------------------------------------

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);

    // ------------------------------------------------------------------
    // 1. Parse & validate params
    // ------------------------------------------------------------------

    const wallet = searchParams.get("wallet");
    if (!wallet) {
      return NextResponse.json(
        { error: "wallet query parameter is required" },
        { status: 400 }
      );
    }

    const limit = Math.min(
      Math.max(parseInt(searchParams.get("limit") ?? "50", 10) || 50, 1),
      100 // hard cap
    );

    const cursor = searchParams.get("cursor"); // cuid of last item

    // ------------------------------------------------------------------
    // 2. Query with cursor-based pagination
    // ------------------------------------------------------------------

    const swaps = await prisma.swap.findMany({
      where: { userWallet: wallet },
      orderBy: { createdAt: "desc" },
      take: limit + 1, // fetch one extra to detect hasMore
      ...(cursor
        ? {
            cursor: { id: cursor },
            skip: 1, // skip the cursor item itself
          }
        : {}),
      select: {
        id: true,
        sourceChain: true,
        sourceToken: true,
        sourceAmount: true,
        destChain: true,
        destToken: true,
        destAmount: true,
        provider: true,
        feeAmount: true,
        feeToken: true,
        txHash: true,
        status: true,
        createdAt: true,
      },
    });

    // ------------------------------------------------------------------
    // 3. Build response
    // ------------------------------------------------------------------

    const hasMore = swaps.length > limit;
    const items = hasMore ? swaps.slice(0, limit) : swaps;
    const nextCursor = hasMore ? items[items.length - 1].id : null;

    return NextResponse.json({
      swaps: items,
      pagination: {
        limit,
        hasMore,
        nextCursor,
      },
    });
  } catch (error) {
    console.error("History error:", error);
    return NextResponse.json(
      { error: "Failed to fetch swap history" },
      { status: 500 }
    );
  }
}
