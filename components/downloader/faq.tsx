// Keep the visible answers and structured data sourced from the same page-specific list.
export const mobileAnswers = [
  {
    question: "How do I download YouTube Shorts on iPhone?",
    answer:
      "Open the page in Safari, paste the link, choose a format and tap Download. When the file is ready, tap Save file. Check Files → Downloads. For compatible videos, use Share → Save Video.",
  },
  {
    question: "How do I save YouTube Shorts on Android?",
    answer:
      "Choose a format and tap Download, then Save file. Chrome shows the transfer under Downloads. If a preview opens, use the browser’s download option.",
  },
]
export const qualityAnswers = [
  {
    question: "Can I download YouTube Shorts in 1080p?",
    answer:
      "Choose 1080p if it appears in the list. Available resolutions and file types vary by video. A video marked Video only has no soundtrack.",
  },
  {
    question: "Why can’t I download files larger than 500 MB?",
    answer:
      "The download service accepts files up to 500 MB. Choose a lower resolution or select a smaller audio track.",
  },
]
export const audioAnswers = [
  {
    question: "Can I download audio from YouTube Shorts?",
    answer:
      "Yes, if a separate track is available. Open Audio to see the actual formats, bitrates and sizes returned for that Short.",
  },
  {
    question: "Why is MP3 unavailable for some videos?",
    answer:
      "Some sources only offer M4A or WebM audio. Choose an available track if it works for your player. We don’t transcode or rename those files as MP3.",
  },
]
export const downloadAnswers = [
  {
    question: "How many videos can I download for free?",
    answer:
      "You get three downloads per browser each day across all video and audio tools. Checking formats is free. Each newly prepared file uses one download. Your allowance resets at 00:00 UTC.",
  },
  {
    question: "Why is my download taking so long?",
    answer:
      "Files usually take 15–30 seconds to prepare. Automatic checks pause after one minute. Choose Check again to continue checking the same request without using another download.",
  },
  {
    question: "Can I download the same file again?",
    answer:
      "Yes. Use Save again while the original link is valid. Changing the format or quality creates a new file and uses another download.",
  },
  {
    question: "Why has my download link expired?",
    answer:
      "Links last about ten minutes from creation. After expiry, generating another file uses a new download. The page asks before starting a new request.",
  },
]

export function FaqSchema({ items }: { items: { question: string; answer: string }[] }) {
  const schema = {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: items.map((item) => ({
      "@type": "Question",
      name: item.question,
      acceptedAnswer: { "@type": "Answer", text: item.answer },
    })),
  }
  return (
    <script
      type="application/ld+json"
      dangerouslySetInnerHTML={{ __html: JSON.stringify(schema).replace(/</g, "\\u003c") }}
    />
  )
}
