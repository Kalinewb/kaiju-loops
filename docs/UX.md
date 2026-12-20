# UX rules

The owner asked for S-tier UI and UX built on https://lawsofux.com/. Each rule below names the law it comes from.
A change to the web app is checked against this file; a rule is broken only with a reason written in the change.

## Attention

- **One thing stands out per screen.** One red element, and one filled button per screen or card. Everything else is
  plain. (Von Restorff Effect)
- **Exceptions first.** Calm when all is well. What needs the owner comes first and is counted. (Pareto Principle,
  Selective Attention)
- **Never state by colour alone.** Every state has a word too. (Von Restorff Effect)
- **Show what changed.** Cards that moved since the owner last looked are marked "new", and a move is animated, so a
  change is not missed. (Selective Attention)
- **The first and last places are the important ones.** Now is first in the navigation; the action to take is first
  in a row and a dangerous one sits apart at the far end. (Serial Position Effect, Fitts's Law)

## Choices

- **Few choices at a time.** Four places in the navigation. A list of options shows at most three with one marked as
  suggested, and the rest behind "Show all". (Hick's Law, Choice Overload, Occam's Razor)
- **One question first.** A form asks the one thing only the owner knows; the other settings have stated defaults
  behind "More choices". (Tesler's Law, Cognitive Load)
- **Presets carry the complexity.** A stage, a team and a goal set dozens of settings; the owner changes one only when
  they want to. (Tesler's Law)
- **Guided and direct.** Every setup works as one question per step and as one page with everything. Both edit the
  same settings. (Mental Model, Flow)

## Words

- **Simple mode speaks plainly.** No ids, model names, commands, addresses or logs until "Show technical detail".
  Advanced shows everything. Every recorded failure, reason and status exists in both wordings. (Cognitive Load,
  Paradox of the Active User)
- **Every wait has a cause.** A status names why it waits, for how long and when it should end, with "Why?" beside it.
  Never a bare "waiting" or "idle". (Mental Model)
- **Help in place, not in a manual.** "Why?" links, stated defaults and a try-it step instead of documentation.
  (Paradox of the Active User)
- **Accept anything, answer precisely.** The idea box takes a sentence, a list, a screenshot or speech and works out
  what it is. What the system says back is exact. (Postel's Law)

## Layout

- **Related things share a box and sit close; the same thing looks the same everywhere.** Columns are regions, a
  state has one style on every screen. (Law of Common Region, Proximity, Similarity, Uniform Connectedness)
- **Small groups.** A column shows a handful of cards and "and N more"; figures come in groups of four or fewer.
  (Miller's Law, Chunking, Working Memory)
- **Keep the context on screen.** A card's detail opens beside the board, the chosen project stays chosen across
  screens, and a summary line follows the owner's choices. (Working Memory)
- **Work like what people know.** A board flows left to right, tabs are tabs, a phone has a bottom bar. (Jakob's Law)
- **Targets are large and near.** 44 px at least; on a phone the main action is at thumb reach and full width.
  (Fitts's Law)

## Time

- **Answer within 400 ms.** An idea is saved at once and shaped afterwards; anything slower shows what is happening.
  (Doherty Threshold)
- **No confirmation dialogs.** Do it and offer Undo. (Flow)
- **Show progress towards an end.** Goals have a bar and a count, setup says "Step 3 of 4", the owner's list counts
  down. (Goal-Gradient Effect, Zeigarnik Effect)
- **Design the worst moment and the last one.** A failure says its cause and offers one fix; setup ends with the first
  task visibly starting. (Peak-End Rule)
- **Setup takes minutes.** The AI fills in what it can read from the project. (Parkinson's Law)

## Looks

- **It has to look good.** People judge a good-looking tool as easier to use, so polish is part of the work, and
  testing must still look for the problems polish hides. (Aesthetic-Usability Effect)
- **Simple shapes.** No gradients, no decoration, no emoji. (Law of Prägnanz)
- **It does not look like an AI product.** Ink on warm paper: no purple, violet or indigo, no accent colour, no
  sparkles, glows, glass or chat bubbles, no "magic" or "smart" in the words. The filled button, the selected tab and
  the focus ring are ink. Colour is kept for state, so a colour always means something. (Von Restorff Effect,
  Jakob's Law: it should feel like a tool, not a demo)
- **Four appearances from one set of tokens:** Light, Dark, AMOLED (true black, lines instead of surfaces) and E-ink
  (black on white, no motion, pages instead of scrolling, "Update now" instead of live refresh).

## Figures

- **A chart's title is the question it answers,** and it says how much data it rests on. A figure that could mislead
  alone is shown with its counterpart. (Cognitive Bias)
