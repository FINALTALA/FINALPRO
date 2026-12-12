/**
 * One size label, safe inside any text direction: the label is isolated
 * from its neighbours and an age range keeps its own order («6–7 سنوات»
 * never reads «7–6», and its number never leaves its word).
 */
export default function SizeLabel({ label }: { label: string }) {
  return (
    <bdi>
      {label.split(/(\d+\s*[–-]\s*\d+)/).map((part, i) =>
        i % 2 === 1 ? <bdi key={i} dir="ltr">{part}</bdi> : part,
      )}
    </bdi>
  );
}
