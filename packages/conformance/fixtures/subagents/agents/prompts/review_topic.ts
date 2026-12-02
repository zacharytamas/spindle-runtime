export default {
  name: "review_topic",
  model: "researcher",
  toolDescription: "Review topic",
  prompt: [
    { type: "text", content: "Review topic: " },
    { type: "env", property: "topic" },
  ],
}
