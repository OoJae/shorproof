import type { Metadata } from "next";
import { PageHero } from "@/components/ui/PageHero";
import { EXPLORER, FOUNDER_BUYS, LAUNCH, LEDGER, SHOR_CA, SHOR_CHART, UPDATED, short } from "@/lib/treasury";

export const metadata: Metadata = {
  title: "$SHOR treasury",
  description: "The $SHOR contract, the creator-fee wallet, what fees may be spent on, and every movement out of it.",
};

const ext = { target: "_blank", rel: "noreferrer" } as const;
const link = "text-bone underline decoration-rule underline-offset-4 transition-colors hover:text-copper";

function Addr({ a, kind = "address" }: { a: string; kind?: "address" | "token" | "tx" }) {
  return (
    <a href={`${EXPLORER}/${kind}/${a}`} {...ext} className={`mono break-all text-sm ${link}`}>
      {a} ↗
    </a>
  );
}

function Rows({ rows }: { rows: [string, React.ReactNode][] }) {
  return (
    <dl className="border-t border-rule">
      {rows.map(([k, v]) => (
        <div key={k} className="grid grid-cols-1 gap-1 border-b border-rule py-5 sm:grid-cols-12 sm:gap-6">
          <dt className="kicker sm:col-span-4 sm:pt-0.5">{k}</dt>
          <dd className="leading-relaxed text-bone/85 sm:col-span-8">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function Section({ kicker, title, children }: { kicker: string; title: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="grid grid-cols-12 gap-x-5 gap-y-8 border-b border-rule py-16 sm:py-20" data-reveal>
      <div className="fade col-span-12 lg:col-span-4">
        <p className="kicker">{kicker}</p>
        <h2 className="h3 mt-4 max-w-[14ch]">{title}</h2>
      </div>
      <div className="fade col-span-12 lg:col-span-8" style={{ "--i": 1 } as React.CSSProperties}>
        {children}
      </div>
    </section>
  );
}

const Empty = ({ children }: { children: React.ReactNode }) => (
  <p className="mono border-y border-rule py-5 text-sm text-ash">{children}</p>
);

export default function Treasury() {
  return (
    <>
      <PageHero kicker="$SHOR · Public treasury" lines={["Where the", <em key="e">fees go.</em>]} art="hero-treasury">
        <p>
          $SHOR launched on Pons with no team allocation and no opening buy. Every trade pays a creator fee to one
          published wallet. This page shows that wallet, what the fees may be spent on, and every movement out of it.
        </p>
      </PageHero>

      <div className="wrap pb-8">
        <Section kicker="The token" title="Contract and launch">
          <Rows
            rows={[
              ["Contract", <Addr key="ca" a={SHOR_CA} kind="token" />],
              ["Network", "Robinhood Chain mainnet (chain ID 4663)"],
              [
                "Pool",
                <a key="p" href={SHOR_CHART} {...ext} className={link}>
                  SHOR/ETH on DexScreener ↗
                </a>,
              ],
              ["Supply", "1,000,000,000 SHOR, fixed. All of it went into the Uniswap v4 pool at launch."],
              [
                "Launched",
                <span key="l">
                  {LAUNCH.when}, block {LAUNCH.block.toLocaleString("en-US")}.{" "}
                  <a href={`${EXPLORER}/tx/${LAUNCH.tx}`} {...ext} className={link}>
                    Launch transaction ↗
                  </a>
                </span>,
              ],
              ["Team allocation", "None."],
              ["Opening buy", "None."],
              [
                "Liquidity",
                <span key="lq">
                  The pool position is held by the Pons locker{" "}
                  <a href={`${EXPLORER}/address/${LAUNCH.locker}`} {...ext} className={`mono ${link}`}>
                    {short(LAUNCH.locker)} ↗
                  </a>
                  . Pons states it can never be withdrawn.
                </span>,
              ],
            ]}
          />
        </Section>

        <Section kicker="Fees" title="What each trade pays">
          <Rows
            rows={[
              [
                "Per buy or sell",
                "4% in total: Pons's 1% trading fee (70% to the fee wallet, 30% to Pons) plus a 3% creator fee to the fee wallet. The fee wallet receives about 3.7% of volume. The 3% was fixed at launch and cannot be changed.",
              ],
              [
                "Fee wallet",
                <span key="fw" className="block">
                  <Addr a={LAUNCH.feeWallet} />
                  <span className="mt-2 block text-ash">
                    The launch wallet. We plan to move fees to a multisig; any change of wallet will be logged on this
                    page.
                  </span>
                </span>,
              ],
              ["Spent only on", "Audits, the Shor Bounty (paid in ETH), infrastructure, and development and marketing."],
              ["Never", "Paid out to holders, used to buy $SHOR, or offered as yield."],
            ]}
          />
        </Section>

        <Section kicker="Ledger" title="Claims and outflows">
          {LEDGER.length === 0 ? (
            <Empty>No fee claims or outflows yet.</Empty>
          ) : (
            <Rows
              rows={LEDGER.map((r) => [
                r.date,
                <span key={r.tx}>
                  {r.what}, {r.amount}.{" "}
                  <a href={`${EXPLORER}/tx/${r.tx}`} {...ext} className={link}>
                    Transaction ↗
                  </a>
                </span>,
              ])}
            />
          )}
        </Section>

        <Section kicker="Founder buys" title="Disclosed in advance">
          <p className="mb-8 max-w-[60ch] leading-relaxed text-bone/85">
            The founder may buy $SHOR on the open market with their own ETH, from a published personal wallet, never
            with creator fees. Each buy is announced and listed here.
          </p>
          {FOUNDER_BUYS.length === 0 ? (
            <Empty>No founder buys yet.</Empty>
          ) : (
            <Rows
              rows={FOUNDER_BUYS.map((b) => [
                b.date,
                <span key={b.tx}>
                  {b.eth} ETH for {b.shor} SHOR from <span className="mono">{short(b.wallet)}</span>.{" "}
                  <a href={`${EXPLORER}/tx/${b.tx}`} {...ext} className={link}>
                    Transaction ↗
                  </a>
                </span>,
              ])}
            />
          )}
        </Section>

        <section className="grid grid-cols-12 gap-x-5 gap-y-4 py-16" data-reveal>
          <p className="kicker fade col-span-12 lg:col-span-4">Read this</p>
          <div className="fade col-span-12 max-w-[60ch] text-sm leading-relaxed text-ash lg:col-span-8" style={{ "--i": 1 } as React.CSSProperties}>
            <p>
              $SHOR is a community token. It gives you no ownership, revenue, yield, governance over protocol security, or
              claim on any treasury. It may go to zero. Shorproof is not affiliated with Robinhood Markets, Inc. Not
              financial advice.
            </p>
            <p className="mt-4">Always check the contract address above. Imitations exist. We never DM first.</p>
            <p className="mono mt-6 text-xs">Last updated {UPDATED}.</p>
          </div>
        </section>
      </div>
    </>
  );
}
