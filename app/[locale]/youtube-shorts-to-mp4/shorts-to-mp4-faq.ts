import { qualityAnswers, mobileAnswers, downloadAnswers } from "@/components/downloader/faq"

export type ShortsToMp4FaqItem = {
  question: string
  answer: string
}

export const SHORTS_TO_MP4_FAQ_ITEMS: ShortsToMp4FaqItem[] = [
  {
    question: "How do I save a YouTube Short as MP4?",
    answer:
      "Paste the link and look for MP4 under Video. Pick a resolution and tap Download. If MP4 is missing, choose another listed format or try a different link.",
  },
  ...qualityAnswers,
  ...mobileAnswers,
  ...downloadAnswers,
]

export const SHORTS_TO_MP4_LAST_MODIFIED = "2026-12-15"
export const SHORTS_TO_MP4_LAST_MODIFIED_ISO = `${SHORTS_TO_MP4_LAST_MODIFIED}T12:00:00.000Z`
