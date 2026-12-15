import { audioAnswers, mobileAnswers, downloadAnswers } from "@/components/downloader/faq"

export type Mp3FaqItem = {
  question: string
  answer: string
}

export const MP3_FAQ_ITEMS: Mp3FaqItem[] = [
  {
    question: "Can I download a 320 kbps MP3?",
    answer:
      "Only when the source lists a 320 kbps MP3. We show the available tracks without increasing the bitrate or changing the file extension.",
  },
  ...audioAnswers,
  ...mobileAnswers,
  ...downloadAnswers,
]

export const MP3_LAST_MODIFIED = "2026-12-15"
