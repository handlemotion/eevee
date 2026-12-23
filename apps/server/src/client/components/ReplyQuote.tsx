import { replyAuthor, type ReplyTo } from '@eevee/shared';

/** The quoted message: who wrote it and up to two lines of what it said. */
export function ReplyQuote({ replyTo, className = '' }: { replyTo: ReplyTo; className?: string }) {
  return (
    <div className={`min-w-0 text-[13px] leading-[18px] whitespace-normal ${className}`}>
      <div className="font-medium">{replyAuthor(replyTo)}</div>
      <div className="line-clamp-2 break-words opacity-75">{replyTo.text}</div>
    </div>
  );
}
