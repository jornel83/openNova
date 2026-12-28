/** Host-maintained guidance for Spark MiniMax-H3-Image. Increment revision on
 * changes. Only instructions for writing prompts, never upstream render tools.
 * https://github.com/MiniMax-AI/MiniMax-H3-Image/tree/main/skills/h3-image-prompt-writing
 * https://huggingface.co/MiniMaxAI/MiniMax-H3-Image-PE
 */
import {sparkImageModel} from '../images/providers.mjs';

export const h3Guide=Object.freeze({model:sparkImageModel,revision:3});
