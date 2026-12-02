export default {
  name: "included_topic",
  model: "researcher",
  toolDescription: "Included topic",
  prompt: [
    { type: "text", content: " Included topic: " },
    { type: "env", property: "topic" },
  ],
}
