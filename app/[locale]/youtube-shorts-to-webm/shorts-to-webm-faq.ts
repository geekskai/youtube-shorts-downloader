import { qualityAnswers, mobileAnswers, downloadAnswers } from "@/components/downloader/faq"

export type ShortsToWebmFaqItem = {
  question: string
  answer: string
}

export const SHORTS_TO_WEBM_FAQ_ITEMS: ShortsToWebmFaqItem[] = [
  {
    question: "Why don’t I see WebM for this Short?",
    answer:
      "WebM availability depends on the source. If it is missing, choose an available format explicitly. An MP4 file will not be relabeled as WebM.",
  },
  ...qualityAnswers,
  ...mobileAnswers,
  ...downloadAnswers,
]

export const SHORTS_TO_WEBM_LAST_MODIFIED = "2026-12-15"
export const SHORTS_TO_WEBM_LAST_MODIFIED_ISO = `${SHORTS_TO_WEBM_LAST_MODIFIED}T12:00:00.000Z`

export function generateShortsToWebmHowToSchema(baseUrl: string) {
  return {
    "@type": "HowTo",
    "@id": `${baseUrl}#howto`,
    name: "How to download a YouTube Short in WebM",
    description:
      "Check whether a Short offers WebM, choose an available resolution and save the file.",
    step: [
      {
        "@type": "HowToStep",
        position: 1,
        name: "Copy the Shorts URL",
        text: "Open the Short on YouTube and copy the share link from the app or browser.",
      },
      {
        "@type": "HowToStep",
        position: 2,
        name: "Paste the link",
        text: "Paste the URL and check the Video list for WebM. Available formats vary by Short.",
      },
      {
        "@type": "HowToStep",
        position: 3,
        name: "Download WebM",
        text: "Choose a WebM resolution and tap Download. When the file is ready, tap Save file.",
      },
    ],
  }
}
