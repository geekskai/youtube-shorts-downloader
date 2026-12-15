import { qualityAnswers, mobileAnswers, downloadAnswers } from "@/components/downloader/faq"

export type VideoFaqItem = {
  question: string
  answer: string
}

export const VIDEO_FAQ_ITEMS: VideoFaqItem[] = [
  {
    question: "Which YouTube links can I use?",
    answer:
      "Paste a watch, youtu.be, Shorts or embed link, or enter the 11-character video ID. Live, private and restricted videos may be unavailable.",
  },
  ...qualityAnswers,
  ...mobileAnswers,
  ...downloadAnswers,
]

export const VIDEO_LAST_MODIFIED = "2026-12-15"
export const VIDEO_LAST_MODIFIED_ISO = `${VIDEO_LAST_MODIFIED}T12:00:00.000Z`
