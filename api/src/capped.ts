export class AnswerTooLarge extends Error {
  constructor() {
    super('answer too large')
  }
}

/** The JSON of a response whose size somebody else chooses. One that is larger than `max` bytes counts as a failure. */
export async function cappedJson(response: Response, max: number): Promise<unknown> {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('empty answer')
  const decoder = new TextDecoder()
  let text = ''
  for (let total = 0; ;) {
    const { done, value } = await reader.read()
    if (done) return JSON.parse(text + decoder.decode())
    total += value.byteLength
    if (total > max) {
      await reader.cancel()
      throw new AnswerTooLarge()
    }
    text += decoder.decode(value, { stream: true })
  }
}
