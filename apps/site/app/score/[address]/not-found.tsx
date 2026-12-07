import { ScoreForm } from "@/components/ScoreForm";

export default function NotFound() {
  return (
    <div className="mx-auto max-w-2xl px-5 py-24">
      <h1 className="text-2xl font-bold">We couldn&apos;t resolve that address</h1>
      <p className="mt-2 text-mute">Use a 0x address or an ENS name that resolves on Ethereum mainnet.</p>
      <div className="mt-8">
        <ScoreForm size="sm" />
      </div>
    </div>
  );
}
