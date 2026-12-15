import { audioAnswers, mobileAnswers, downloadAnswers } from "@/components/downloader/faq"

export type AudioFaqItem = {
  question: string
  answer: string
}

export const AUDIO_FAQ_ITEMS: AudioFaqItem[] = [
  {
    question: "How do I choose an audio track?",
    answer:
      "Compare the available bitrates and file sizes under Audio. Pick a format your player supports. Switching formats before you start a download is free.",
  },
  ...audioAnswers,
  ...mobileAnswers,
  ...downloadAnswers,
]

export const AUDIO_LAST_MODIFIED = "2026-12-15"
