import defaultMdxComponents from 'fumadocs-ui/mdx';
import { Accordion, Accordions } from 'fumadocs-ui/components/accordion';
import { Step, Steps } from 'fumadocs-ui/components/steps';
import { Tab, Tabs } from 'fumadocs-ui/components/tabs';
import type { MDXComponents } from 'mdx/types';
import { Callout } from './callout';
import { Card, Cards } from './card';
import { AccessDemo } from './demos/access';
import { ChatDemo, HomeDemo } from './demos/chat';
import { CloudDemo } from './demos/cloud';
import { ColourDemo } from './demos/colour';
import { HowItWorks, Word } from './demos/how-it-works';
import { ThemeDemo } from './demos/theme';
import { WhereDemo } from './demos/where';
import { WhoSeesDemo } from './demos/who-sees';
import { Face } from './face';
import { Hero, Links } from './hero';
import { Keys } from './keys';
import { Prompt, Prompts } from './prompt';
import { Clip, Shot } from './shot';
import { Tag } from './tag';

export function getMDXComponents(components?: MDXComponents) {
  return {
    ...defaultMdxComponents,
    AccessDemo,
    Accordion,
    Accordions,
    Callout,
    Card,
    Cards,
    ChatDemo,
    Clip,
    CloudDemo,
    ColourDemo,
    Face,
    Hero,
    HomeDemo,
    HowItWorks,
    Keys,
    Links,
    Prompt,
    Prompts,
    Shot,
    Step,
    Steps,
    Tab,
    Tabs,
    Tag,
    ThemeDemo,
    WhereDemo,
    WhoSeesDemo,
    Word,
    ...components,
  } satisfies MDXComponents;
}

export const useMDXComponents = getMDXComponents;

declare global {
  type MDXProvidedComponents = ReturnType<typeof getMDXComponents>;
}
