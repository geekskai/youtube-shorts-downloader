import {
  mobileAnswers,
  qualityAnswers,
  audioAnswers,
  downloadAnswers,
} from "@/components/downloader/faq"

export type HomeFaqItem = {
  question: string
  answer: string
}

export const HOME_FAQ_ITEMS: HomeFaqItem[] = [
  {
    question: "Can I download a Short without installing an app?",
    answer:
      "Use your browser and paste a Shorts, watch or youtu.be link. You don’t need to sign in. Only download material you have permission to save.",
  },
  ...mobileAnswers,
  ...qualityAnswers,
  ...audioAnswers,
  ...downloadAnswers,
]

export const HOME_LAST_MODIFIED = "2026-12-15"
export const HOME_LAST_MODIFIED_ISO = `${HOME_LAST_MODIFIED}T12:00:00.000Z`
