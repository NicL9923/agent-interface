export const CHANNEL_TOPIC_MAX = 60;
export const CHANNEL_DESCRIPTION_MAX = 400;

export interface TopicChannel {
  botId: string;
  parentBotId: string;
  ownerId: string;
  topic: string;
  name: string;
  description: string;
  createdAt: string;
}

export interface CreateChannelInput {
  requestId?: string;
  topic: string;
  description?: string;
  instructions?: string;
}

export interface ChannelListResponse {
  channels: TopicChannel[];
}
