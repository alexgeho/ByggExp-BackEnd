import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import {
  DEFAULT_LONEARTER,
  LONEART_EDITABLE,
  Loneart,
  LoneartOverride,
  mergeLonearter,
} from "./lonearter";
import {
  PayrollLoneart,
  PayrollLoneartDocument,
} from "./schemas/payroll-loneart.schema";
import { LoneartDto } from "./dto/loneart.dto";
import { SKV_RATES } from "./skv-rates";

// Lön → Inställningar → Lönearter: the company's list (built-ins + changes +
// own lönearter).
@Injectable()
export class LoneartService {
  constructor(
    @InjectModel(PayrollLoneart.name)
    private model: Model<PayrollLoneartDocument>,
  ) {}

  async list(companyId: string): Promise<Loneart[]> {
    const overrides = await this.model.find({ companyId }).lean().exec();
    return mergeLonearter(overrides as unknown as LoneartOverride[]);
  }

  skvRates() {
    return SKV_RATES;
  }

  async create(companyId: string, dto: LoneartDto): Promise<Loneart> {
    if (!dto.code || !dto.name || !dto.kind) {
      throw new BadRequestException("code, name and kind are required");
    }
    const taken =
      DEFAULT_LONEARTER.some((l) => l.code === dto.code) ||
      (await this.model.exists({ companyId, code: dto.code }));
    if (taken) throw new ConflictException("Löneart number already used");
    await this.model.create({
      ...pick(dto),
      companyId,
      code: dto.code,
      custom: true,
    });
    return this.one(companyId, dto.code);
  }

  async update(
    companyId: string,
    code: string,
    dto: LoneartDto,
  ): Promise<Loneart> {
    const builtIn = DEFAULT_LONEARTER.some((l) => l.code === code);
    const own = await this.model.exists({ companyId, code, custom: true });
    if (!builtIn && !own) throw new NotFoundException("Unknown löneart");
    await this.model
      .findOneAndUpdate(
        { companyId, code },
        {
          $set: pick(dto),
          $setOnInsert: { companyId, code, custom: !builtIn },
        },
        { upsert: true },
      )
      .exec();
    return this.one(companyId, code);
  }

  // Built-in: back to the default. Own löneart: deleted.
  async reset(companyId: string, code: string): Promise<Loneart | null> {
    await this.model.deleteOne({ companyId, code }).exec();
    return (await this.list(companyId)).find((l) => l.code === code) || null;
  }

  private async one(companyId: string, code: string): Promise<Loneart> {
    const found = (await this.list(companyId)).find((l) => l.code === code);
    if (!found) throw new NotFoundException("Unknown löneart");
    return found;
  }
}

function pick(dto: LoneartDto) {
  const out: Record<string, unknown> = {};
  for (const k of LONEART_EDITABLE) {
    if ((dto as Record<string, unknown>)[k] !== undefined) {
      out[k] = (dto as Record<string, unknown>)[k];
    }
  }
  return out;
}
