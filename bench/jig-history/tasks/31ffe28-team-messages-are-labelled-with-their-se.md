Team messages are labelled with their sender; run.start records task_id; an unknown cost is never the best

Found reviewing jig ui in a browser: a delivered team message read as the
person's own (you: ...), a run without a reported cost was starred as the
cheapest, and the UI guessed task ids from the text, wrong for --task-id.
steer gains from, run.start gains task_id (both additive v1). Each fix has
a test that fails without it.
